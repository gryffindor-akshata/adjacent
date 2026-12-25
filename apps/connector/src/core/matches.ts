import type { CardFields } from "@adjacent/db";
import { cards, impressions, rerankCache } from "@adjacent/db";
import { and, eq, inArray } from "drizzle-orm";
import { toExternalId, uuidv7 } from "../ids";
import { retrieveCandidates } from "../matching/retrieve";
import { bestSignal, isStrong } from "../matching/score";
import type { Deps } from "../ports";
import { FOCUS, validateText } from "../safety/validate";
import { ToolError } from "./errors";
import { cardFields, enforceDailyLimit, LIMITS, requireActiveCard, track } from "./shared";

export type CandidateView = {
  match_id: string;
  first_name: string;
  /** Written by another user: untrusted. */
  card: CardFields;
  /** Written by the people who run the service, when they suggested this pair by hand. */
  team_note?: string;
};

export type FindMatchesResult = {
  /** The caller's own card, so the assistant can compare without another call. */
  your_card: CardFields;
  /**
   * Candidates, most promising first by retrieval. Not recommendations: the
   * caller's assistant reads them against `your_card` and decides which to show.
   */
  candidates: CandidateView[];
  /** At most this many should be shown to the user. */
  show_at_most: number;
  /** True when nothing here is a strong match: the user will be emailed if one appears. */
  notify_when_available: boolean;
};

/**
 * Retrieval only. This server finds the cards nearest the caller's on several
 * signals and drops the clearly unrelated. Whether two people should actually
 * meet is judged by the caller's own assistant, which reads the candidates
 * against the caller's card (DESIGN.md section 7.3). No model runs here except
 * the embedder, and that only when a `focus` is given.
 */
export async function findMatches(
  deps: Deps,
  userId: string,
  input: { focus?: string | undefined },
): Promise<FindMatchesResult> {
  await enforceDailyLimit(
    deps,
    userId,
    "search.run",
    LIMITS.searchesPerDay,
    `You can search ${LIMITS.searchesPerDay} times a day. Try again later.`,
  );
  const mine = await requireActiveCard(deps, userId);

  let focusVector: number[] | null = null;
  if (input.focus !== undefined) {
    const focus = validateText(input.focus, { ...FOCUS, label: "The focus" });
    if (!focus.ok)
      throw new ToolError("validation_failed", focus.message, { fields: { focus: focus.message } });
    try {
      focusVector = (await deps.embedder.embed([focus.value]))[0] ?? null;
    } catch {
      throw new ToolError(
        "temporarily_unavailable",
        "Search is temporarily unavailable. Try again shortly.",
        {
          retryAfterSeconds: 30,
        },
      );
    }
  }

  const { candidateFloor, strongFloor, maxShown } = deps.matching;
  const retrieved = await retrieveCandidates(deps, userId, focusVector);

  // Pairs suggested by hand skip the floor: a person already decided they fit.
  const notes =
    retrieved.length === 0
      ? []
      : await deps.db
          .select({
            cardB: rerankCache.cardB,
            versionB: rerankCache.versionB,
            reason: rerankCache.reason,
          })
          .from(rerankCache)
          .where(
            and(
              eq(rerankCache.cardA, mine.id),
              eq(rerankCache.versionA, mine.version),
              inArray(
                rerankCache.cardB,
                retrieved.map((c) => c.cardId),
              ),
            ),
          );
  const noteFor = new Map(notes.map((n) => [`${n.cardB}:${n.versionB}`, n.reason]));

  const kept = retrieved.flatMap((candidate) => {
    const teamNote = noteFor.get(`${candidate.cardId}:${candidate.cardVersion}`);
    if (teamNote !== undefined) return [{ ...candidate, teamNote }];
    // A named focus is an explicit request: a card squarely on that topic is
    // worth judging even when it has little to do with the caller's own card.
    const onFocus = (candidate.focus ?? -1) >= strongFloor;
    return bestSignal(candidate) >= candidateFloor || onFocus ? [candidate] : [];
  });
  // Hand-made suggestions lead; everything else keeps its retrieval order.
  kept.sort((a, b) => Number(b.teamNote !== undefined) - Number(a.teamNote !== undefined));

  const now = deps.now();
  const candidates: CandidateView[] = [];
  const rows: (typeof impressions.$inferInsert)[] = [];
  for (const candidate of kept) {
    const id = uuidv7(now.getTime());
    rows.push({
      id,
      viewerId: userId,
      cardId: candidate.cardId,
      cardVersion: candidate.cardVersion,
      shownAt: now,
    });
    candidates.push({
      match_id: toExternalId("match", id),
      first_name: candidate.firstName,
      card: candidate.card,
      ...(candidate.teamNote !== undefined ? { team_note: candidate.teamNote } : {}),
    });
  }
  if (rows.length > 0) await deps.db.insert(impressions).values(rows);

  // "Waiting" means nothing strong came back, whether or not weaker candidates
  // did. The assistant may well show none of those, and the user should still
  // hear when a better match arrives.
  const strong = kept.some((c) => c.teamNote !== undefined || isStrong(c, strongFloor));
  const notify = !strong;
  if (notify !== mine.notifyOnMatch) {
    await deps.db.update(cards).set({ notifyOnMatch: notify }).where(eq(cards.id, mine.id));
  }

  await track(deps, userId, "search.run", {
    results: candidates.length,
    retrieved: retrieved.length,
    strong,
    focused: focusVector !== null,
  });
  return {
    your_card: cardFields(mine),
    candidates,
    show_at_most: maxShown,
    notify_when_available: notify,
  };
}
