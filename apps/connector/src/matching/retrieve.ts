import { blocks, cards, intros, rerankCache, users } from "@adjacent/db";
import { and, asc, desc, eq, gt, inArray, isNotNull, ne, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { addDays, cardFields, LIMITS } from "../core/shared";
import type { Candidate, Deps } from "../ports";
import { reciprocalRankFusion, WEIGHTS } from "./score";

const me = alias(cards, "me");

/** Cosine similarity from pgvector's cosine distance operator. */
const similarity = (a: unknown, b: unknown) => sql<number>`(1 - (${a} <=> ${b}))`;
const literal = (vector: number[]) => sql`${JSON.stringify(vector)}::vector`;

/**
 * Who may be shown to this user at all. Applied inside every ranked list, so a
 * list of N is N people we are allowed to show, however much history the
 * caller has. Filtering after ranking would silently shrink the list.
 */
function eligible(deps: Deps, userId: string): SQL {
  const now = deps.now().toISOString();
  const reRequestCutoff = addDays(deps.now(), -LIMITS.reRequestDays).toISOString();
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
  const filter = and(
    eq(cards.status, "active"),
    gt(cards.expiresAt, deps.now()),
    ne(cards.userId, userId),
    isNotNull(cards.embExploring),
    isNotNull(cards.embLookingFor),
    isNotNull(cards.embOffering),
    sql`not ${blockedEitherWay}`,
    sql`not ${introHistory}`,
    sql`${pendingReceived} < ${LIMITS.maxPendingReceived}`,
  );
  if (!filter) throw new Error("empty eligibility filter");
  return filter;
}

/**
 * One ranked list of card IDs: the eligible cards closest to the caller on a
 * single signal. Ordering by one distance expression is what lets each list
 * use its own vector index once the table is large enough to need one.
 */
async function nearest(
  deps: Deps,
  userId: string,
  distance: SQL,
  limit: number,
): Promise<string[]> {
  const rows = await deps.db
    .select({ id: cards.id })
    .from(cards)
    .innerJoin(me, eq(me.userId, userId))
    .where(eligible(deps, userId))
    .orderBy(asc(distance), asc(cards.id))
    .limit(limit);
  return rows.map((row) => row.id);
}

/**
 * Lexical list: eligible cards that share terms with what the caller explores
 * and needs. Dense vectors blur rare exact terms (a regulation, a city, a
 * framework); this catches them. The caller's lexemes are OR-ed, because a
 * card will never contain all of them.
 *
 * ts_rank has no inverse document frequency, so common words count as much as
 * rare ones. Rank fusion limits the damage: this list can promote a candidate
 * but cannot outvote the three dense lists on its own.
 */
export async function lexicalList(deps: Deps, userId: string, limit: number): Promise<string[]> {
  const query = sql`(
    select string_agg(quote_literal(lexeme), ' | ')::tsquery
    from unnest(to_tsvector('english', ${me.exploring} || ' ' || ${me.lookingFor}))
  )`;
  const rank = sql<number>`ts_rank(${cards.searchTsv}, ${query}, 1)`;
  const rows = await deps.db
    .select({ id: cards.id })
    .from(cards)
    .innerJoin(me, eq(me.userId, userId))
    .where(and(eligible(deps, userId), sql`${cards.searchTsv} @@ ${query}`))
    .orderBy(desc(rank), asc(cards.id))
    .limit(limit);
  return rows.map((row) => row.id);
}

/**
 * Pairs the people who run the service suggested by hand (`suggestMatch`),
 * for this version of the caller's card. Similarity may disagree with a
 * person's judgement, so these get their own list and reach the results
 * whatever the vectors say.
 */
async function knownGood(deps: Deps, userId: string, limit: number): Promise<string[]> {
  const rows = await deps.db
    .select({ id: rerankCache.cardB })
    .from(rerankCache)
    .innerJoin(
      me,
      and(
        eq(me.userId, userId),
        eq(rerankCache.cardA, me.id),
        eq(rerankCache.versionA, me.version),
      ),
    )
    .orderBy(desc(rerankCache.score), desc(rerankCache.createdAt))
    .limit(limit);
  return rows.map((row) => row.id);
}

/** Loads full candidates, with their component similarities, in the given order. */
async function hydrate(
  deps: Deps,
  userId: string,
  ids: string[],
  focus: number[] | null,
): Promise<Candidate[]> {
  if (ids.length === 0) return [];
  const exploring = similarity(cards.embExploring, me.embExploring);
  const topic = focus
    ? sql<number>`(0.5 * ${exploring} + 0.5 * ${similarity(cards.embExploring, literal(focus))})`
    : exploring;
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
      callerNeeds: similarity(cards.embOffering, me.embLookingFor).as("caller_needs"),
      focus: (focus ? similarity(cards.embExploring, literal(focus)) : sql<number | null>`null`).as(
        "focus_similarity",
      ),
      candidateNeeds: similarity(cards.embLookingFor, me.embOffering).as("candidate_needs"),
    })
    .from(cards)
    .innerJoin(users, eq(users.id, cards.userId))
    .innerJoin(me, eq(me.userId, userId))
    // Eligibility again: a card can be paused or blocked between the two queries.
    .where(and(inArray(cards.id, ids), eligible(deps, userId)));

  const byId = new Map(
    rows.map((row) => {
      const parts = {
        topic: Number(row.topic),
        callerNeeds: Number(row.callerNeeds),
        candidateNeeds: Number(row.candidateNeeds),
      };
      const candidate: Candidate = {
        cardId: row.cardId,
        userId: row.userId,
        cardVersion: row.cardVersion,
        firstName: row.firstName,
        card: cardFields(row),
        ...parts,
        ...(row.focus !== null ? { focus: Number(row.focus) } : {}),
        score:
          WEIGHTS.topic * parts.topic +
          WEIGHTS.callerNeeds * parts.callerNeeds +
          WEIGHTS.candidateNeeds * parts.candidateNeeds,
      };
      return [row.cardId, candidate] as const;
    }),
  );
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/**
 * Fused retrieval (DESIGN.md section 7.2): one ranked list per question, then
 * reciprocal rank fusion, with the top few of each list guaranteed a place.
 *
 *   topic        is their problem close to mine?
 *   they offer   is what they bring close to the person I described needing?
 *   they need    is what I bring close to the person they described needing?
 *   lexical      do our cards share specific terms?
 *   focus        (optional) is their problem close to the topic I just named?
 *   suggested    pairs matched by hand for this version of my card
 */
async function fused(deps: Deps, userId: string, focus: number[] | null): Promise<Candidate[]> {
  const { listSize, pool, reservePerList, lexical: useLexical } = deps.matching;
  const lists = await Promise.all([
    nearest(deps, userId, sql`${cards.embExploring} <=> ${me.embExploring}`, listSize),
    nearest(deps, userId, sql`${cards.embOffering} <=> ${me.embLookingFor}`, listSize),
    nearest(deps, userId, sql`${cards.embLookingFor} <=> ${me.embOffering}`, listSize),
    useLexical ? lexicalList(deps, userId, listSize) : Promise.resolve([]),
    focus
      ? nearest(deps, userId, sql`${cards.embExploring} <=> ${literal(focus)}`, listSize)
      : Promise.resolve([]),
    knownGood(deps, userId, reservePerList),
  ]);
  const order = reciprocalRankFusion(lists.filter((list) => list.length > 0));
  // Reserved places first, then the best of the rest, all kept in fused order.
  const reserved = new Set(lists.flatMap((list) => list.slice(0, reservePerList)));
  const rest = order.filter((id) => !reserved.has(id)).slice(0, Math.max(0, pool - reserved.size));
  const keep = new Set([...reserved, ...rest]);
  const ids = order.filter((id) => keep.has(id)).slice(0, pool);
  return hydrate(deps, userId, ids, focus);
}

/**
 * The original design: one query ordered by a weighted sum of the three
 * similarities. Kept so the evaluation can measure fusion against it. It
 * cannot use a vector index, and a same-topic crowd can push out a candidate
 * with strong mutual fit.
 */
async function weighted(deps: Deps, userId: string, focus: number[] | null): Promise<Candidate[]> {
  const exploring = similarity(cards.embExploring, me.embExploring);
  const topic = focus
    ? sql<number>`(0.5 * ${exploring} + 0.5 * ${similarity(cards.embExploring, literal(focus))})`
    : exploring;
  const score = sql<number>`(${WEIGHTS.topic} * ${topic}
    + ${WEIGHTS.callerNeeds} * ${similarity(cards.embOffering, me.embLookingFor)}
    + ${WEIGHTS.candidateNeeds} * ${similarity(cards.embLookingFor, me.embOffering)})`;
  const rows = await deps.db
    .select({ id: cards.id })
    .from(cards)
    .innerJoin(me, eq(me.userId, userId))
    .where(eligible(deps, userId))
    .orderBy(desc(score), asc(cards.id))
    .limit(deps.matching.pool);
  return hydrate(
    deps,
    userId,
    rows.map((row) => row.id),
    focus,
  );
}

/** Candidates for the caller's assistant, best first by the retrieval strategy's own ordering. */
export function retrieveCandidates(
  deps: Deps,
  userId: string,
  focus: number[] | null,
): Promise<Candidate[]> {
  return deps.matching.strategy === "fused"
    ? fused(deps, userId, focus)
    : weighted(deps, userId, focus);
}
