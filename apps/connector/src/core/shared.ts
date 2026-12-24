import type { CardFields, CardStatus } from "@adjacent/db";
import { cards, events, type users } from "@adjacent/db";
import { and, count, eq, gt } from "drizzle-orm";
import type { Deps } from "../ports";
import { ToolError } from "./errors";

export const DAY_MS = 86_400_000;

export const LIMITS = {
  cardTtlDays: 30,
  introTtlDays: 14,
  /** After an intro closes, the same pair cannot be re-requested for this long. */
  reRequestDays: 90,
  matchIdTtlDays: 7,
  savesPerDay: 10,
  searchesPerDay: 30,
  introRequestsPerWeek: 5,
  maxPendingReceived: 10,
  reportsBeforeReview: 3,
} as const;

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

type EventProps = Record<string, string | number | boolean | null>;

/** Records a funnel event. Props must never contain user-written text or contact details. */
export async function track(
  deps: Deps,
  userId: string | null,
  type: string,
  props: EventProps = {},
): Promise<void> {
  await deps.db.insert(events).values({ userId, type, props, createdAt: deps.now() });
}

/** Throws `rate_limited` when the user already has `limit` events of this type in the last day. */
export async function enforceDailyLimit(
  deps: Deps,
  userId: string,
  type: string,
  limit: number,
  message: string,
): Promise<void> {
  const since = addDays(deps.now(), -1);
  const [row] = await deps.db
    .select({ n: count() })
    .from(events)
    .where(and(eq(events.userId, userId), eq(events.type, type), gt(events.createdAt, since)));
  if ((row?.n ?? 0) >= limit) {
    throw new ToolError("rate_limited", message, { retryAfterSeconds: 3600 });
  }
}

export type CardRow = typeof cards.$inferSelect;
export type UserRow = typeof users.$inferSelect;

export function cardFields(
  row: Pick<CardRow, "exploring" | "lookingFor" | "offering">,
): CardFields {
  return { exploring: row.exploring, looking_for: row.lookingFor, offering: row.offering };
}

/** What a card's owner is told. `flagged` is internal: the owner sees `pending`. */
export type VisibleCardStatus = Exclude<CardStatus, "flagged">;

/**
 * The stored status as the owner should see it: an active card past its expiry
 * date reads as expired, and a card held for review reads as pending.
 */
export function effectiveCardStatus(
  row: Pick<CardRow, "status" | "expiresAt">,
  now: Date,
): VisibleCardStatus {
  if (row.status === "flagged") return "pending";
  return row.status === "active" && row.expiresAt <= now ? "expired" : row.status;
}

export async function loadCard(deps: Deps, userId: string): Promise<CardRow | undefined> {
  const [row] = await deps.db.select().from(cards).where(eq(cards.userId, userId)).limit(1);
  return row;
}

/** Loads the caller's card and throws the matching error unless it is active and unexpired. */
export async function requireActiveCard(deps: Deps, userId: string): Promise<CardRow> {
  const row = await loadCard(deps, userId);
  if (!row) {
    throw new ToolError(
      "no_card",
      "You need to publish a card first. Draft one and call save_card.",
    );
  }
  switch (effectiveCardStatus(row, deps.now())) {
    case "active":
      return row;
    case "pending":
      throw new ToolError(
        "card_pending",
        "Your card is still being processed. Try again in a minute.",
        {
          retryAfterSeconds: 60,
        },
      );
    case "paused":
      throw new ToolError(
        "card_paused",
        "Your card is paused. Resume it with set_card_status first.",
      );
    case "expired":
      throw new ToolError(
        "card_expired",
        "Your card has expired. Renew it with set_card_status first.",
      );
    case "rejected":
      throw new ToolError(
        "card_rejected",
        "Your card was not accepted. Save a revised card first.",
      );
  }
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomHex(bytes: number): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return Array.from(buffer, (b) => b.toString(16).padStart(2, "0")).join("");
}
