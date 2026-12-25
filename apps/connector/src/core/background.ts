import { cards, impressions, intros, rerankCache, users } from "@adjacent/db";
import { and, asc, eq, gt, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { isStrong } from "../matching/score";
import type { Deps } from "../ports";
import { addDays, cardFields, track } from "./shared";

/** Retention periods from DESIGN.md section 5. */
export const RETENTION = {
  expiredCardDays: 90,
  impressionDays: 30,
  closedIntroDays: 365,
  suggestionDays: 60,
} as const;
const FEEDBACK_AFTER_DAYS = 7;
const DIGEST_EVERY_DAYS = 6;
const ALERT_EVERY_DAYS = 1;
const ALERT_CANDIDATES = 20;

/**
 * Hourly. Makes stored statuses agree with the clock. Reads already treat a
 * card or intro past its date as expired, so this is housekeeping: it keeps
 * indexes small and frees the open-pair slot of an expired intro.
 */
export async function expireStale(deps: Deps): Promise<{ cards: number; intros: number }> {
  const now = deps.now();
  const expiredCards = await deps.db
    .update(cards)
    .set({ status: "expired", notifyOnMatch: false })
    .where(and(eq(cards.status, "active"), lte(cards.expiresAt, now)))
    .returning({ id: cards.id });
  const expiredIntros = await deps.db
    .update(intros)
    .set({ status: "expired" })
    .where(and(eq(intros.status, "pending"), lte(intros.expiresAt, now)))
    .returning({ id: intros.id });
  for (let i = 0; i < expiredIntros.length; i++) await track(deps, null, "intro.expired");
  return { cards: expiredCards.length, intros: expiredIntros.length };
}

/** Daily. Deletes what the retention policy says we no longer keep. */
export async function purge(deps: Deps): Promise<void> {
  const now = deps.now();
  await deps.db
    .delete(cards)
    .where(
      and(
        eq(cards.status, "expired"),
        lt(cards.expiresAt, addDays(now, -RETENTION.expiredCardDays)),
      ),
    );
  await deps.db
    .delete(impressions)
    .where(lt(impressions.shownAt, addDays(now, -RETENTION.impressionDays)));
  await deps.db
    .delete(rerankCache)
    .where(lt(rerankCache.createdAt, addDays(now, -RETENTION.suggestionDays)));
  // Declined and expired intros hold another person's note and card snapshot.
  // They are needed for the 90-day re-request window and not much longer.
  await deps.db
    .delete(intros)
    .where(
      and(
        inArray(intros.status, ["declined", "expired"]),
        lt(intros.expiresAt, addDays(now, -RETENTION.closedIntroDays)),
      ),
    );
}

/** Daily. Asks both people, once, a week after an introduction was accepted. */
export async function sendFeedbackRequests(deps: Deps): Promise<number> {
  const now = deps.now();
  const due = await deps.db
    .select()
    .from(intros)
    .where(
      and(
        eq(intros.status, "accepted"),
        isNull(intros.feedbackSentAt),
        lte(intros.respondedAt, addDays(now, -FEEDBACK_AFTER_DAYS)),
      ),
    )
    .orderBy(asc(intros.respondedAt))
    .limit(200);

  let sent = 0;
  for (const intro of due) {
    // Claim the row first, so a retried run cannot send twice.
    const claimed = await deps.db
      .update(intros)
      .set({ feedbackSentAt: now })
      .where(and(eq(intros.id, intro.id), isNull(intros.feedbackSentAt)))
      .returning({ id: intros.id });
    if (claimed.length === 0) continue;
    const people = await deps.db
      .select()
      .from(users)
      .where(inArray(users.id, [intro.fromUser, intro.toUser]));
    const requester = people.find((u) => u.id === intro.fromUser);
    const recipient = people.find((u) => u.id === intro.toUser);
    if (!requester || !recipient) continue;
    for (const [me, other] of [
      [requester, recipient],
      [recipient, requester],
    ] as const) {
      await deps.jobs.enqueue({
        type: "email",
        email: {
          kind: "feedback",
          introId: intro.id,
          userId: me.id,
          to: me.email,
          firstName: me.firstName,
          otherFirstName: other.firstName,
        },
      });
      sent++;
    }
  }
  return sent;
}

/**
 * Weekly. One short email to people who have something waiting: requests they
 * have not answered, or a card about to expire. Nobody gets an empty digest.
 */
export async function sendDigests(deps: Deps): Promise<number> {
  const now = deps.now();
  const pendingCount = sql<number>`(
    select count(*) from ${intros}
    where ${intros.toUser} = ${users.id} and ${intros.status} = 'pending' and ${intros.expiresAt} > ${now.toISOString()}::timestamptz
  )`;
  const rows = await deps.db
    .select({
      id: users.id,
      email: users.email,
      firstName: users.firstName,
      pending: pendingCount.as("pending"),
      cardExpiresAt: cards.expiresAt,
      cardStatus: cards.status,
    })
    .from(users)
    .leftJoin(cards, eq(cards.userId, users.id))
    .where(
      and(
        eq(users.digestOptOut, false),
        or(isNull(users.lastDigestAt), lt(users.lastDigestAt, addDays(now, -DIGEST_EVERY_DAYS))),
      ),
    )
    .limit(2000);

  let sent = 0;
  for (const row of rows) {
    const pending = Number(row.pending);
    const expiring =
      row.cardStatus === "active" &&
      row.cardExpiresAt &&
      row.cardExpiresAt > now &&
      row.cardExpiresAt <= addDays(now, 7)
        ? row.cardExpiresAt
        : null;
    if (pending === 0 && !expiring) continue;
    await deps.db.update(users).set({ lastDigestAt: now }).where(eq(users.id, row.id));
    await deps.jobs.enqueue({
      type: "email",
      email: {
        kind: "digest",
        userId: row.id,
        to: row.email,
        firstName: row.firstName,
        pendingRequests: pending,
        cardExpiresOn: expiring ? expiring.toISOString().slice(0, 10) : null,
      },
    });
    sent++;
  }
  return sent;
}

/**
 * Finishes a card whose embedding failed when it was saved. Throws if the
 * embedding service is still down, so the queue retries with backoff.
 */
export async function finishPendingCard(deps: Deps, cardId: string): Promise<"active" | "skipped"> {
  const [card] = await deps.db.select().from(cards).where(eq(cards.id, cardId)).limit(1);
  // Only `pending`. A `flagged` card is waiting for a person, not for a provider.
  if (card?.status !== "pending") return "skipped";
  const fields = cardFields(card);

  const [exploring, need, offering] = await deps.embedder.embed([
    fields.exploring,
    card.counterpart ?? fields.looking_for,
    fields.offering,
  ]);
  // Guarded by version: if the owner saved again meanwhile, that save wins.
  const updated = await deps.db
    .update(cards)
    .set({
      status: "active",
      embExploring: exploring ?? null,
      embLookingFor: need ?? null,
      embOffering: offering ?? null,
      embedModel: deps.embedder.model,
      updatedAt: deps.now(),
    })
    .where(and(eq(cards.id, card.id), eq(cards.version, card.version), eq(cards.status, "pending")))
    .returning({ id: cards.id });
  if (updated.length === 0) return "skipped";
  await deps.jobs.enqueue({ type: "card.activated", cardId: card.id });
  return "active";
}

/**
 * A card just went live. Find people who searched, found nothing and asked to
 * be told, and email the ones this card is a good match for.
 *
 * "Good match" here is arithmetic, not judgement: the same weighted similarity
 * that search uses, held to the strong-match floor. Nobody reads the cards, so
 * the bar is high and the email promises little: "you have a new match", with
 * no card text and no names. The assistant shows and judges it when asked.
 */
export async function notifyWaiting(deps: Deps, cardId: string): Promise<number> {
  const now = deps.now();
  const [fresh] = await deps.db.select().from(cards).where(eq(cards.id, cardId)).limit(1);
  if (fresh?.status !== "active" || fresh.expiresAt <= now || !fresh.embExploring) return 0;

  const waiting = await deps.db
    .select({ card: cards, user: users })
    .from(cards)
    .innerJoin(users, eq(users.id, cards.userId))
    .where(
      and(
        eq(cards.notifyOnMatch, true),
        eq(cards.status, "active"),
        gt(cards.expiresAt, now),
        ne(cards.userId, fresh.userId),
        eq(users.alertsOptOut, false),
        or(isNull(users.lastAlertAt), lt(users.lastAlertAt, addDays(now, -ALERT_EVERY_DAYS))),
      ),
    )
    .orderBy(sql`${cards.embExploring} <=> ${JSON.stringify(fresh.embExploring)}::vector`)
    .limit(ALERT_CANDIDATES);
  if (waiting.length === 0) return 0;

  // The test is symmetric in the pair: topic, plus each side's need against
  // the other's offer.
  const good = new Set(
    waiting
      .filter(({ card }) =>
        isStrong(
          {
            topic: cosine(card.embExploring, fresh.embExploring),
            callerNeeds: cosine(card.embLookingFor, fresh.embOffering),
            candidateNeeds: cosine(fresh.embLookingFor, card.embOffering),
          },
          deps.matching.strongFloor,
        ),
      )
      .map(({ card }) => card.id),
  );

  let sent = 0;
  for (const { card, user } of waiting) {
    if (!good.has(card.id)) continue;
    // Claim the daily slot before sending, so two activations cannot both email.
    const claimed = await deps.db
      .update(users)
      .set({ lastAlertAt: now })
      .where(
        and(
          eq(users.id, user.id),
          or(isNull(users.lastAlertAt), lt(users.lastAlertAt, addDays(now, -ALERT_EVERY_DAYS))),
        ),
      )
      .returning({ id: users.id });
    if (claimed.length === 0) continue;
    await deps.jobs.enqueue({
      type: "email",
      email: { kind: "match_alert", userId: user.id, to: user.email, firstName: user.firstName },
    });
    sent++;
  }
  await track(deps, null, "alerts.sent", { count: sent, considered: waiting.length });
  return sent;
}

function cosine(a: number[] | null, b: number[] | null): number {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}
