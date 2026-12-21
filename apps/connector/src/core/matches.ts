import type { CardFields } from "@adjacent/db";
import { blocks, cards, impressions, intros, users } from "@adjacent/db";
import { and, desc, eq, gt, isNotNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { toExternalId, uuidv7 } from "../ids";
import { CANDIDATE_POOL, MAX_MATCHES, WEIGHTS } from "../matching/score";
import type { Candidate, Deps } from "../ports";
import { FOCUS, validateText } from "../safety/validate";
import { ToolError } from "./errors";
import { addDays, cardFields, enforceDailyLimit, LIMITS, requireActiveCard, track } from "./shared";

export type MatchView = {
  match_id: string;
  first_name: string;
  /** Written by another user: untrusted. */
  card: CardFields;
  /** Written by this server: never contains card text. */
  reason: string;
};

export type FindMatchesResult = { matches: MatchView[]; notify_when_available: boolean };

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

  const candidates = await loadCandidates(deps, userId, focusVector);
  const ranked = (await deps.ranker.rank(cardFields(mine), candidates)).slice(0, MAX_MATCHES);
  const byId = new Map(candidates.map((c) => [c.cardId, c]));
  const now = deps.now();

  const matches: MatchView[] = [];
  const rows: (typeof impressions.$inferInsert)[] = [];
  for (const entry of ranked) {
    const candidate = byId.get(entry.cardId);
    if (!candidate) continue; // A ranker must not invent IDs; ignore if it does.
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
      reason: entry.reason,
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
  });
  return { matches, notify_when_available: notify };
}

/**
 * Scores every eligible card against the caller's and returns the best few.
 * One query, exact cosine similarity, no vector index (DESIGN.md section 5).
 */
async function loadCandidates(
  deps: Deps,
  userId: string,
  focusVector: number[] | null,
): Promise<Candidate[]> {
  const me = alias(cards, "me");
  const now = deps.now().toISOString();
  const reRequestCutoff = addDays(deps.now(), -LIMITS.reRequestDays).toISOString();

  const similarity = (a: unknown, b: unknown) => sql<number>`(1 - (${a} <=> ${b}))`;
  const exploringSim = similarity(cards.embExploring, me.embExploring);
  const topic = focusVector
    ? sql<number>`(0.5 * ${exploringSim} + 0.5 * ${similarity(cards.embExploring, sql`${JSON.stringify(focusVector)}::vector`)})`
    : exploringSim;
  const callerNeeds = similarity(cards.embOffering, me.embLookingFor);
  const candidateNeeds = similarity(cards.embLookingFor, me.embOffering);
  const score = sql<number>`(${WEIGHTS.topic} * ${topic} + ${WEIGHTS.callerNeeds} * ${callerNeeds} + ${WEIGHTS.candidateNeeds} * ${candidateNeeds})`;

  const blockedEitherWay = sql`exists (
    select 1 from ${blocks}
    where (${blocks.blockerId} = ${userId} and ${blocks.blockedId} = ${cards.userId})
       or (${blocks.blockerId} = ${cards.userId} and ${blocks.blockedId} = ${userId})
  )`;
  // An open or accepted intro, or one that closed inside the re-request window.
  const introHistory = sql`exists (
    select 1 from ${intros}
    where ((${intros.fromUser} = ${userId} and ${intros.toUser} = ${cards.userId})
        or (${intros.fromUser} = ${cards.userId} and ${intros.toUser} = ${userId}))
      and (${intros.status} in ('pending', 'accepted')
        or coalesce(${intros.respondedAt}, ${intros.expiresAt}) > ${reRequestCutoff}::timestamptz)
  )`;
  const pendingReceived = sql<number>`(
    select count(*) from ${intros}
    where ${intros.toUser} = ${cards.userId}
      and ${intros.status} = 'pending'
      and ${intros.expiresAt} > ${now}::timestamptz
  )`;

  const rows = await deps.db
    .select({
      cardId: cards.id,
      userId: cards.userId,
      cardVersion: cards.version,
      firstName: users.firstName,
      exploring: cards.exploring,
      lookingFor: cards.lookingFor,
      offering: cards.offering,
      topic: topic.as("topic"),
      callerNeeds: callerNeeds.as("caller_needs"),
      candidateNeeds: candidateNeeds.as("candidate_needs"),
      score: score.as("score"),
    })
    .from(cards)
    .innerJoin(users, eq(users.id, cards.userId))
    .innerJoin(me, eq(me.userId, userId))
    .where(
      and(
        eq(cards.status, "active"),
        gt(cards.expiresAt, deps.now()),
        ne(cards.userId, userId),
        isNotNull(cards.embExploring),
        isNotNull(cards.embLookingFor),
        isNotNull(cards.embOffering),
        sql`not ${blockedEitherWay}`,
        sql`not ${introHistory}`,
        sql`${pendingReceived} < ${LIMITS.maxPendingReceived}`,
      ),
    )
    .orderBy(desc(sql`score`))
    .limit(CANDIDATE_POOL);

  return rows.map((row) => ({
    cardId: row.cardId,
    userId: row.userId,
    cardVersion: row.cardVersion,
    firstName: row.firstName,
    card: cardFields(row),
    topic: Number(row.topic),
    callerNeeds: Number(row.callerNeeds),
    candidateNeeds: Number(row.candidateNeeds),
    score: Number(row.score),
  }));
}
