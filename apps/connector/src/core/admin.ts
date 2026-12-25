import type { CardFields } from "@adjacent/db";
import { cards, intros, reports, rerankCache, users } from "@adjacent/db";
import { and, count, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Deps } from "../ports";
import { normalise } from "../safety/validate";
import { cardFields, track } from "./shared";

export type AdminStats = {
  users: number;
  activeCards: number;
  flaggedCards: number;
  pendingIntros: number;
  acceptedIntros: number;
  /** Of accepted intros with a recipient answer, how many said useful. The product's success metric. */
  usefulYes: number;
  usefulAnswered: number;
};

const one = async (query: Promise<{ n: number }[]>) => (await query)[0]?.n ?? 0;

export async function adminStats(deps: Deps): Promise<AdminStats> {
  const db = deps.db;
  const now = deps.now();
  return {
    users: await one(db.select({ n: count() }).from(users)),
    activeCards: await one(
      db
        .select({ n: count() })
        .from(cards)
        .where(and(eq(cards.status, "active"), gt(cards.expiresAt, now))),
    ),
    flaggedCards: await one(
      db.select({ n: count() }).from(cards).where(eq(cards.status, "flagged")),
    ),
    pendingIntros: await one(
      db
        .select({ n: count() })
        .from(intros)
        .where(and(eq(intros.status, "pending"), gt(intros.expiresAt, now))),
    ),
    acceptedIntros: await one(
      db.select({ n: count() }).from(intros).where(eq(intros.status, "accepted")),
    ),
    usefulYes: await one(
      db.select({ n: count() }).from(intros).where(eq(intros.feedbackUseful, true)),
    ),
    usefulAnswered: await one(
      db.select({ n: count() }).from(intros).where(sql`${intros.feedbackUseful} is not null`),
    ),
  };
}

export type AdminCard = {
  id: string;
  firstName: string;
  email: string;
  card: CardFields;
  reports: { reason: string; details: string | null }[];
};

/** Cards pulled from search after repeated reports, oldest first, with what was reported. */
export async function flaggedCards(deps: Deps): Promise<AdminCard[]> {
  const rows = await deps.db
    .select({ card: cards, user: users })
    .from(cards)
    .innerJoin(users, eq(users.id, cards.userId))
    .where(eq(cards.status, "flagged"))
    .orderBy(cards.updatedAt)
    .limit(100);
  if (rows.length === 0) return [];
  const all = await deps.db
    .select()
    .from(reports)
    .where(
      and(
        inArray(
          reports.cardId,
          rows.map((r) => r.card.id),
        ),
        isNull(reports.resolvedAt),
      ),
    );
  return rows.map(({ card, user }) => ({
    id: card.id,
    firstName: user.firstName,
    email: user.email,
    card: cardFields(card),
    reports: all
      .filter((r) => r.cardId === card.id)
      .map((r) => ({ reason: r.reason, details: r.details })),
  }));
}

/** Recent live cards, for matching people by hand while the network is small. */
export async function liveCards(deps: Deps): Promise<Omit<AdminCard, "reports">[]> {
  const rows = await deps.db
    .select({ card: cards, user: users })
    .from(cards)
    .innerJoin(users, eq(users.id, cards.userId))
    .where(and(eq(cards.status, "active"), gt(cards.expiresAt, deps.now())))
    .orderBy(desc(cards.updatedAt))
    .limit(200);
  return rows.map(({ card, user }) => ({
    id: card.id,
    firstName: user.firstName,
    email: user.email,
    card: cardFields(card),
  }));
}

/**
 * Closes a review. "restore" puts the card back in search; "reject" removes it
 * and the owner is told to revise it. Either way the open reports are resolved.
 */
export async function resolveFlaggedCard(
  deps: Deps,
  cardId: string,
  decision: "restore" | "reject",
  admin: string,
): Promise<boolean> {
  const now = deps.now();
  const [card] = await deps.db.select().from(cards).where(eq(cards.id, cardId)).limit(1);
  if (card?.status !== "flagged") return false;

  // A card with no embeddings (flagged while pending) goes back through the finish job.
  const restored = card.embExploring ? "active" : "pending";
  await deps.db
    .update(cards)
    .set(
      decision === "restore"
        ? { status: restored, updatedAt: now }
        : { status: "rejected", rejectedReason: "abuse", notifyOnMatch: false, updatedAt: now },
    )
    .where(and(eq(cards.id, cardId), eq(cards.status, "flagged")));
  await deps.db
    .update(reports)
    .set({ resolvedAt: now })
    .where(and(eq(reports.cardId, cardId), isNull(reports.resolvedAt)));
  if (decision === "restore") {
    await deps.jobs.enqueue(
      restored === "active" ? { type: "card.activated", cardId } : { type: "card.finish", cardId },
    );
  }
  // The admin's address is not user data in the product sense, but events
  // carry no email addresses at all: record that it happened, not who.
  void admin;
  await track(deps, null, "admin.card_reviewed", { decision });
  return true;
}

export type SuggestResult = "suggested" | "not_found" | "same_owner" | "bad_reason";

/**
 * Matches two founders by hand. Records the pair in both directions, so each
 * leads the other's next search with this note attached, and
 * sends both the ordinary "you have a new match" email. No introduction is
 * created: each still decides for themselves whether to ask.
 */
export async function suggestMatch(
  deps: Deps,
  cardAId: string,
  cardBId: string,
  rawReason: string,
): Promise<SuggestResult> {
  const reason = normalise(rawReason);
  // The note is shown outside the untrusted block as the service's own words, so it is held to plain-text rules.
  if (reason.length < 10 || [...reason].length > 160 || /[<>{}`]|https?:|www\.|@/i.test(reason))
    return "bad_reason";

  const now = deps.now();
  const rows = await deps.db
    .select({ card: cards, user: users })
    .from(cards)
    .innerJoin(users, eq(users.id, cards.userId))
    .where(
      and(
        inArray(cards.id, [cardAId, cardBId]),
        eq(cards.status, "active"),
        gt(cards.expiresAt, now),
      ),
    );
  const a = rows.find((r) => r.card.id === cardAId);
  const b = rows.find((r) => r.card.id === cardBId);
  if (!a || !b) return "not_found";
  if (a.user.id === b.user.id) return "same_owner";

  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as const) {
    await deps.db
      .insert(rerankCache)
      .values({
        cardA: from.card.id,
        versionA: from.card.version,
        cardB: to.card.id,
        versionB: to.card.version,
        score: 3,
        reason,
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: [rerankCache.cardA, rerankCache.versionA, rerankCache.cardB, rerankCache.versionB],
        set: { score: 3, reason, createdAt: now },
      });
    if (!from.user.alertsOptOut) {
      await deps.jobs.enqueue({
        type: "email",
        email: {
          kind: "match_alert",
          userId: from.user.id,
          to: from.user.email,
          firstName: from.user.firstName,
        },
      });
    }
  }
  await track(deps, null, "admin.match_suggested");
  return "suggested";
}
