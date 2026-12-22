import type { CardFields } from "@adjacent/db";
import { cards, impressions, rerankCache } from "@adjacent/db";
import { and, eq, inArray } from "drizzle-orm";
import { toExternalId, uuidv7 } from "../ids";
import { safeReason, templateReason } from "../matching/reason";
import { retrieveCandidates } from "../matching/retrieve";
import type { Candidate, Deps, Grade } from "../ports";
import { FOCUS, validateText } from "../safety/validate";
import { ToolError } from "./errors";
import {
  type CardRow,
  cardFields,
  enforceDailyLimit,
  LIMITS,
  requireActiveCard,
  track,
} from "./shared";

export type MatchView = {
  match_id: string;
  first_name: string;
  /** Written by another user: untrusted. */
  card: CardFields;
  /** Written by this server or its judge: never contains card text. */
  reason: string;
};

export type FindMatchesResult = { matches: MatchView[]; notify_when_available: boolean };

type Chosen = { candidate: Candidate; reason: string };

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

  const candidates = await retrieveCandidates(deps, userId, focusVector);
  const { chosen, judged } = await choose(deps, mine, candidates);
  const now = deps.now();

  const matches: MatchView[] = [];
  const rows: (typeof impressions.$inferInsert)[] = [];
  for (const { candidate, reason } of chosen) {
    const id = uuidv7(now.getTime());
    rows.push({
      id,
      viewerId: userId,
      cardId: candidate.cardId,
      cardVersion: candidate.cardVersion,
      shownAt: now,
    });
    matches.push({
      match_id: toExternalId("match", id),
      first_name: candidate.firstName,
      card: candidate.card,
      reason,
    });
  }
  if (rows.length > 0) await deps.db.insert(impressions).values(rows);

  const notify = matches.length === 0;
  if (notify !== mine.notifyOnMatch) {
    await deps.db.update(cards).set({ notifyOnMatch: notify }).where(eq(cards.id, mine.id));
  }

  await track(deps, userId, "search.run", {
    results: matches.length,
    pool: candidates.length,
    focused: focusVector !== null,
    judged,
  });
  return { matches, notify_when_available: notify };
}

/**
 * Decides which candidates are worth showing, and why.
 *
 * Normal path: the judge grades each candidate against the caller's card and
 * anything below `minGrade` is dropped. Verdicts are cached per pair of card
 * versions, so a repeat search costs nothing until one of the two cards changes.
 *
 * Fallback path, when the judge fails: retrieval order, a conservative
 * weighted-similarity threshold, and fixed-wording reasons. Fewer and plainer
 * results, never an error.
 */
async function choose(
  deps: Deps,
  mine: CardRow,
  candidates: Candidate[],
): Promise<{ chosen: Chosen[]; judged: boolean }> {
  const { maxMatches, minGrade, vectorFloor } = deps.matching;
  if (candidates.length === 0) return { chosen: [], judged: true };

  let verdicts: Map<string, { grade: Grade; reason: string }>;
  try {
    verdicts = await verdictsFor(deps, mine, candidates);
  } catch {
    const chosen = candidates
      .filter((c) => c.score >= vectorFloor)
      .slice(0, maxMatches)
      .map((candidate) => ({ candidate, reason: templateReason(candidate) }));
    return { chosen, judged: false };
  }

  const chosen = candidates
    .map((candidate, rank) => ({ candidate, rank, verdict: verdicts.get(candidate.cardId) }))
    // A candidate the judge did not grade is not shown: silence is not approval.
    .filter((entry) => entry.verdict !== undefined && entry.verdict.grade >= minGrade)
    // Best grade first; retrieval order breaks ties.
    .sort((a, b) => (b.verdict?.grade ?? 0) - (a.verdict?.grade ?? 0) || a.rank - b.rank)
    .slice(0, maxMatches)
    .map(({ candidate, verdict }) => ({
      candidate,
      reason: safeReason(verdict?.reason ?? "", candidate.card) ?? templateReason(candidate),
    }));
  return { chosen, judged: true };
}

async function verdictsFor(
  deps: Deps,
  mine: CardRow,
  candidates: Candidate[],
): Promise<Map<string, { grade: Grade; reason: string }>> {
  const cached = await deps.db
    .select()
    .from(rerankCache)
    .where(
      and(
        eq(rerankCache.cardA, mine.id),
        eq(rerankCache.versionA, mine.version),
        inArray(
          rerankCache.cardB,
          candidates.map((c) => c.cardId),
        ),
      ),
    );
  const versions = new Map(candidates.map((c) => [c.cardId, c.cardVersion]));
  const verdicts = new Map<string, { grade: Grade; reason: string }>();
  for (const row of cached) {
    if (versions.get(row.cardB) === row.versionB) {
      verdicts.set(row.cardB, { grade: clampGrade(row.score), reason: row.reason });
    }
  }

  const fresh = candidates.filter((c) => !verdicts.has(c.cardId));
  if (fresh.length === 0) return verdicts;

  // Shuffled so a model's position bias does not systematically favour the
  // top of the retrieval order.
  const batch = shuffle(fresh.map((c) => ({ cardId: c.cardId, card: c.card })));
  const judgements = await deps.judge.grade(cardFields(mine), batch);

  const rows: (typeof rerankCache.$inferInsert)[] = [];
  for (const judgement of judgements) {
    const version = versions.get(judgement.cardId);
    // Ignore IDs the judge invented and duplicates.
    if (version === undefined || verdicts.has(judgement.cardId)) continue;
    const grade = clampGrade(judgement.grade);
    verdicts.set(judgement.cardId, { grade, reason: judgement.reason });
    rows.push({
      cardA: mine.id,
      versionA: mine.version,
      cardB: judgement.cardId,
      versionB: version,
      score: grade,
      reason: judgement.reason.slice(0, 500),
      createdAt: deps.now(),
    });
  }
  if (rows.length > 0) await deps.db.insert(rerankCache).values(rows).onConflictDoNothing();
  return verdicts;
}

function clampGrade(value: number): Grade {
  const rounded = Math.round(value);
  return rounded <= 0 ? 0 : rounded >= 3 ? 3 : (rounded as Grade);
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = copy[i] as T;
    copy[i] = copy[j] as T;
    copy[j] = a;
  }
  return copy;
}
