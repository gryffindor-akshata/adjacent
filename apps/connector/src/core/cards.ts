import type { CardFields, CardStatus } from "@adjacent/db";
import { cards } from "@adjacent/db";
import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "../ids";
import type { Deps, ModerationVerdict } from "../ports";
import { CARD_FIELD, normalise, validateText } from "../safety/validate";
import { ToolError } from "./errors";
import {
  addDays,
  type CardRow,
  cardFields,
  effectiveCardStatus,
  enforceDailyLimit,
  LIMITS,
  loadCard,
  track,
  type VisibleCardStatus,
} from "./shared";

export type CardView = CardFields & {
  status: VisibleCardStatus;
  version: number;
  expires_at: string;
};

function view(row: CardRow, now: Date): CardView {
  return {
    ...cardFields(row),
    status: effectiveCardStatus(row, now),
    version: row.version,
    expires_at: row.expiresAt.toISOString(),
  };
}

export async function getMyCard(deps: Deps, userId: string): Promise<{ card: CardView | null }> {
  const row = await loadCard(deps, userId);
  return { card: row ? view(row, deps.now()) : null };
}

const FIELD_LABELS = {
  exploring: "What you are exploring",
  looking_for: "What you are looking for",
  offering: "What you offer",
} as const;

const REJECTION_MESSAGES: Record<Exclude<ModerationVerdict, { allow: true }>["reason"], string> = {
  spam: "The card reads as promotional. Describe what you are working on instead.",
  abuse: "The card contains abusive language.",
  solicitation: "Cards cannot be used to sell services or recruit. Describe what you are building.",
  instructions:
    "The card contains text addressed to an AI assistant. Write it as a plain description for other founders.",
  pii: "The card contains personal details. Remove names, contact details and identifying information.",
  not_founder_related: "Cards are for founders describing what they are building or exploring.",
};

/**
 * The rewrite is model output derived from user text. It is never shown to
 * anyone, only embedded, but it is still bounded and normalised before storage.
 */
function usableCounterpart(raw: string | null): string | null {
  if (!raw) return null;
  const text = normalise(raw);
  if (text.length < 10) return null;
  return [...text].slice(0, 400).join("");
}

export type SaveCardResult = { status: VisibleCardStatus; version: number; expires_at: string };

export async function saveCard(
  deps: Deps,
  userId: string,
  input: CardFields,
): Promise<SaveCardResult> {
  await enforceDailyLimit(
    deps,
    userId,
    "card.saved",
    LIMITS.savesPerDay,
    `You can save your card ${LIMITS.savesPerDay} times a day. Try again later.`,
  );

  const clean = {} as CardFields;
  const fieldErrors: Record<string, string> = {};
  for (const key of ["exploring", "looking_for", "offering"] as const) {
    const result = validateText(input[key], { ...CARD_FIELD, label: FIELD_LABELS[key] });
    if (result.ok) clean[key] = result.value;
    else fieldErrors[key] = result.message;
  }
  if (Object.keys(fieldErrors).length > 0) {
    throw new ToolError("validation_failed", Object.values(fieldErrors).join(" "), {
      fields: fieldErrors,
    });
  }

  // One model call reviews the card and rewrites the need; then the three
  // texts are embedded. Both run inline so the card is searchable as soon as
  // this call returns. If either provider is unavailable the card is stored as
  // `pending` (invisible to search) for the queue to finish.
  let ready = true;
  let embeddings: number[][] | null = null;
  let counterpart: string | null = null;
  try {
    const review = await deps.reviewer.reviewCard(clean);
    if (!review.verdict.allow) {
      await track(deps, userId, "card.rejected", { reason: review.verdict.reason });
      throw new ToolError("card_rejected", REJECTION_MESSAGES[review.verdict.reason]);
    }
    counterpart = usableCounterpart(review.counterpart);
    // The need is embedded as the person who would satisfy it, so that it sits
    // in the same register as other people's offers (DESIGN.md section 7.1).
    embeddings = await deps.embedder.embed([
      clean.exploring,
      counterpart ?? clean.looking_for,
      clean.offering,
    ]);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    ready = false;
  }

  const now = deps.now();
  const held = (await loadCard(deps, userId))?.status === "flagged";
  const values = {
    exploring: clean.exploring,
    lookingFor: clean.looking_for,
    offering: clean.offering,
    counterpart,
    embExploring: embeddings?.[0] ?? null,
    embLookingFor: embeddings?.[1] ?? null,
    embOffering: embeddings?.[2] ?? null,
    embedModel: embeddings ? deps.embedder.model : null,
    // A card held for review stays held: editing it must not put it back in search.
    status: held ? ("flagged" as const) : ready ? ("active" as const) : ("pending" as const),
    rejectedReason: null,
    expiresAt: addDays(now, LIMITS.cardTtlDays),
    updatedAt: now,
  };

  const [row] = await deps.db
    .insert(cards)
    .values({ id: uuidv7(now.getTime()), userId, ...values })
    .onConflictDoUpdate({
      target: cards.userId,
      set: { ...values, version: sql`${cards.version} + 1` },
    })
    .returning();
  if (!row) throw new Error("card upsert returned no row");

  await track(deps, userId, "card.saved", { version: row.version, status: row.status });
  if (row.status === "pending") await deps.jobs.enqueue({ type: "card.finish", cardId: row.id });
  if (row.status === "active") await deps.jobs.enqueue({ type: "card.activated", cardId: row.id });
  return {
    status: effectiveCardStatus(row, now),
    version: row.version,
    expires_at: row.expiresAt.toISOString(),
  };
}

export type CardStatusAction = "pause" | "resume" | "renew";

export async function setCardStatus(
  deps: Deps,
  userId: string,
  action: CardStatusAction,
): Promise<{ status: VisibleCardStatus; expires_at: string }> {
  const row = await loadCard(deps, userId);
  if (!row)
    throw new ToolError("no_card", "You do not have a card yet. Draft one and call save_card.");

  const now = deps.now();
  const current = effectiveCardStatus(row, now);
  if (current === "rejected") {
    throw new ToolError("card_rejected", "Your card was not accepted. Save a revised card first.");
  }
  if (current === "pending") {
    throw new ToolError(
      "card_pending",
      "Your card is still being processed. Try again in a minute.",
      {
        retryAfterSeconds: 60,
      },
    );
  }

  let status: CardStatus = row.status;
  if (row.status === "flagged") {
    throw new ToolError(
      "card_pending",
      "Your card is being reviewed and cannot be changed right now.",
    );
  }
  let expiresAt = row.expiresAt;
  if (action === "pause") {
    // Pausing an expired card is a no-op: it is already out of search.
    if (current === "active") status = "paused";
  } else if (action === "resume") {
    if (current === "expired") {
      throw new ToolError("card_expired", "Your card has expired. Use the renew action instead.");
    }
    status = "active";
  } else {
    status = current === "paused" ? "paused" : "active";
    expiresAt = addDays(now, LIMITS.cardTtlDays);
  }

  const [updated] = await deps.db
    .update(cards)
    .set({ status, expiresAt, updatedAt: now })
    .where(eq(cards.id, row.id))
    .returning();
  if (!updated) throw new Error("card update returned no row");

  await track(deps, userId, "card.status_changed", { action });
  return { status: effectiveCardStatus(updated, now), expires_at: updated.expiresAt.toISOString() };
}
