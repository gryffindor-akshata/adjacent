import { blocks, cards, impressions, intros, reports } from "@adjacent/db";
import { and, countDistinct, eq } from "drizzle-orm";
import { fromExternalId, uuidv7 } from "../ids";
import type { Deps } from "../ports";
import { ToolError } from "./errors";
import { LIMITS, track } from "./shared";

export type ReportReason = "spam" | "abuse" | "not_founder" | "other";

export async function reportCard(
  deps: Deps,
  userId: string,
  input: {
    match_id?: string | undefined;
    intro_id?: string | undefined;
    reason: ReportReason;
    details?: string | undefined;
  },
): Promise<{ reported: true }> {
  if ((input.match_id === undefined) === (input.intro_id === undefined)) {
    throw new ToolError("validation_failed", "Provide exactly one of match_id or intro_id.");
  }
  const notFound = () => new ToolError("not_found", "Nothing to report with that ID.");

  // Resolve the reported person, and their card if it still exists. Both
  // lookups are scoped to the caller, so an ID cannot be used to probe.
  let authorId: string;
  let cardId: string | null;
  if (input.match_id !== undefined) {
    const impressionId = fromExternalId("match", input.match_id);
    if (!impressionId) throw notFound();
    const [row] = await deps.db
      .select({ cardId: cards.id, authorId: cards.userId })
      .from(impressions)
      .innerJoin(cards, eq(cards.id, impressions.cardId))
      .where(and(eq(impressions.id, impressionId), eq(impressions.viewerId, userId)))
      .limit(1);
    if (!row) throw notFound();
    ({ authorId, cardId } = row);
  } else {
    const introId = fromExternalId("intro", input.intro_id ?? "");
    if (!introId) throw notFound();
    const [intro] = await deps.db.select().from(intros).where(eq(intros.id, introId)).limit(1);
    if (!intro || (intro.fromUser !== userId && intro.toUser !== userId)) throw notFound();
    authorId = intro.fromUser === userId ? intro.toUser : intro.fromUser;
    const [card] = await deps.db
      .select({ id: cards.id })
      .from(cards)
      .where(eq(cards.userId, authorId))
      .limit(1);
    cardId = card?.id ?? null;
  }

  const now = deps.now();
  // One row hides each from the other: every lookup checks both directions.
  await deps.db
    .insert(blocks)
    .values({ blockerId: userId, blockedId: authorId, createdAt: now })
    .onConflictDoNothing();

  if (cardId) {
    const [already] = await deps.db
      .select({ id: reports.id })
      .from(reports)
      .where(and(eq(reports.cardId, cardId), eq(reports.reporterId, userId)))
      .limit(1);
    if (!already) {
      await deps.db.insert(reports).values({
        id: uuidv7(now.getTime()),
        reporterId: userId,
        cardId,
        reason: input.reason,
        details: input.details?.slice(0, 500) ?? null,
        createdAt: now,
      });
      const [tally] = await deps.db
        .select({ n: countDistinct(reports.reporterId) })
        .from(reports)
        .where(eq(reports.cardId, cardId));
      if ((tally?.n ?? 0) >= LIMITS.reportsBeforeReview) {
        // `flagged` removes the card from search until a person reviews it.
        await deps.db
          .update(cards)
          .set({ status: "flagged", updatedAt: now })
          .where(and(eq(cards.id, cardId), eq(cards.status, "active")));
      }
      await track(deps, userId, "card.reported", { reason: input.reason });
    }
  }
  return { reported: true };
}
