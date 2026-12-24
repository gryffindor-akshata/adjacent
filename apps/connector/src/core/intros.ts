import type { CardFields, IntroStatus } from "@adjacent/db";
import { blocks, cards, impressions, intros, users } from "@adjacent/db";
import { and, count, desc, eq, gt, inArray, lte, or } from "drizzle-orm";
import { fromExternalId, toExternalId, uuidv7 } from "../ids";
import type { Deps, ModerationVerdict } from "../ports";
import { NOTE, validateText } from "../safety/validate";
import { ToolError } from "./errors";
import {
  addDays,
  cardFields,
  effectiveCardStatus,
  LIMITS,
  randomHex,
  requireActiveCard,
  sha256Hex,
  track,
} from "./shared";

type IntroRow = typeof intros.$inferSelect;

export function effectiveIntroStatus(
  row: Pick<IntroRow, "status" | "expiresAt">,
  now: Date,
): IntroStatus {
  return row.status === "pending" && row.expiresAt <= now ? "expired" : row.status;
}

function betweenUsers(a: string, b: string) {
  return or(
    and(eq(intros.fromUser, a), eq(intros.toUser, b)),
    and(eq(intros.fromUser, b), eq(intros.toUser, a)),
  );
}

const NOTE_REJECTIONS: Record<Exclude<ModerationVerdict, { allow: true }>["reason"], string> = {
  spam: "The note reads as promotional. Say why you would like to talk.",
  abuse: "The note contains abusive language.",
  solicitation: "Notes cannot be used to sell services or recruit.",
  instructions:
    "The note contains text addressed to an AI assistant. Write it to the person directly.",
  pii: "Leave contact details out of the note. They are shared automatically if the person accepts.",
  not_founder_related: "The note should explain why you would like an introduction.",
};

export type RequestIntroResult = {
  intro_id: string;
  status: "pending";
  remaining_this_week: number;
};

export async function requestIntro(
  deps: Deps,
  userId: string,
  input: { match_id: string; note: string },
): Promise<RequestIntroResult> {
  const now = deps.now();
  const gone = () =>
    new ToolError("not_found", "That match is no longer available. Run find_matches again.");

  // A match_id only resolves for the user it was shown to, and only for a week.
  const impressionId = fromExternalId("match", input.match_id);
  if (!impressionId) throw gone();
  const [target] = await deps.db
    .select({ card: cards, user: users })
    .from(impressions)
    .innerJoin(cards, eq(cards.id, impressions.cardId))
    .innerJoin(users, eq(users.id, cards.userId))
    .where(
      and(
        eq(impressions.id, impressionId),
        eq(impressions.viewerId, userId),
        gt(impressions.shownAt, addDays(now, -LIMITS.matchIdTtlDays)),
      ),
    )
    .limit(1);
  if (!target) throw gone();
  const recipientId = target.user.id;

  const note = validateText(input.note, { ...NOTE, label: "The note" });
  if (!note.ok)
    throw new ToolError("validation_failed", note.message, { fields: { note: note.message } });

  const mine = await requireActiveCard(deps, userId);
  const [me] = await deps.db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!me) throw new Error("authenticated user has no row");

  // Close any pending intro between the pair that has passed its expiry, so
  // history checks and the open-pair unique index agree with the clock.
  await deps.db
    .update(intros)
    .set({ status: "expired" })
    .where(
      and(
        betweenUsers(userId, recipientId),
        eq(intros.status, "pending"),
        lte(intros.expiresAt, now),
      ),
    );

  const history = await deps.db
    .select()
    .from(intros)
    .where(betweenUsers(userId, recipientId))
    .orderBy(desc(intros.createdAt))
    .limit(10);
  const remaining = async () => LIMITS.introRequestsPerWeek - (await sentThisWeek(deps, userId));

  for (const past of history) {
    if (past.status === "pending" && past.fromUser === userId) {
      // Idempotent: asking again returns the request that is already open.
      return {
        intro_id: toExternalId("intro", past.id),
        status: "pending",
        remaining_this_week: await remaining(),
      };
    }
    if (past.status === "pending") {
      throw new ToolError(
        "already_requested",
        `${target.user.firstName} has already asked you for an introduction. Use list_intros, then respond_to_intro.`,
      );
    }
    if (past.status === "accepted") {
      throw new ToolError(
        "already_requested",
        "You have already been introduced. Use list_intros to see their contact details.",
      );
    }
    const closedAt = past.respondedAt ?? past.expiresAt;
    const reopenAt = addDays(closedAt, LIMITS.reRequestDays);
    if (reopenAt > now) {
      throw new ToolError(
        "already_requested",
        `An earlier introduction request between you two has closed. You can ask again after ${reopenAt.toISOString().slice(0, 10)}.`,
      );
    }
  }

  if ((await remaining()) <= 0) {
    throw new ToolError(
      "quota_exceeded",
      `You can request ${LIMITS.introRequestsPerWeek} introductions per week. Try again in a few days.`,
      { retryAfterSeconds: 86_400 },
    );
  }

  // Deliberately one vague message for every reason, so a block is not revealed.
  const unavailable = () =>
    new ToolError("recipient_unavailable", "This person is not taking introductions right now.");
  if (effectiveCardStatus(target.card, now) !== "active") throw unavailable();
  const [blocked] = await deps.db
    .select({ n: count() })
    .from(blocks)
    .where(
      or(
        and(eq(blocks.blockerId, userId), eq(blocks.blockedId, recipientId)),
        and(eq(blocks.blockerId, recipientId), eq(blocks.blockedId, userId)),
      ),
    );
  if ((blocked?.n ?? 0) > 0) throw unavailable();
  const [pending] = await deps.db
    .select({ n: count() })
    .from(intros)
    .where(
      and(eq(intros.toUser, recipientId), eq(intros.status, "pending"), gt(intros.expiresAt, now)),
    );
  if ((pending?.n ?? 0) >= LIMITS.maxPendingReceived) throw unavailable();

  // Fails closed: without a moderation verdict nothing is sent to another person.
  let verdict: ModerationVerdict;
  try {
    verdict = await deps.reviewer.reviewNote(note.value);
  } catch {
    throw new ToolError(
      "temporarily_unavailable",
      "Introductions are temporarily unavailable. Try again shortly.",
      {
        retryAfterSeconds: 60,
      },
    );
  }
  if (!verdict.allow) {
    const message = NOTE_REJECTIONS[verdict.reason];
    throw new ToolError("validation_failed", message, { fields: { note: message } });
  }

  const id = uuidv7(now.getTime());
  const linkNonce = randomHex(32);
  const requesterCard = cardFields(mine);
  try {
    await deps.db.insert(intros).values({
      id,
      fromUser: userId,
      toUser: recipientId,
      fromCardSnapshot: requesterCard,
      toCardSnapshot: cardFields(target.card),
      note: note.value,
      status: "pending",
      linkNonceHash: await sha256Hex(linkNonce),
      createdAt: now,
      expiresAt: addDays(now, LIMITS.introTtlDays),
    });
  } catch (error) {
    // Lost a race on the open-pair unique index: someone inserted first.
    const [open] = await deps.db
      .select()
      .from(intros)
      .where(
        and(betweenUsers(userId, recipientId), inArray(intros.status, ["pending", "accepted"])),
      )
      .limit(1);
    if (!open) throw error;
    if (open.fromUser === userId && open.status === "pending") {
      return {
        intro_id: toExternalId("intro", open.id),
        status: "pending",
        remaining_this_week: await remaining(),
      };
    }
    throw new ToolError(
      "already_requested",
      "An introduction between you two is already open. Use list_intros.",
    );
  }

  await deps.mailer.send({
    kind: "intro_request",
    introId: id,
    to: target.user.email,
    recipientFirstName: target.user.firstName,
    requesterFirstName: me.firstName,
    requesterCard,
    note: note.value,
    linkNonce,
    expiresAt: addDays(now, LIMITS.introTtlDays).toISOString(),
  });
  await track(deps, userId, "intro.requested");
  return {
    intro_id: toExternalId("intro", id),
    status: "pending",
    remaining_this_week: await remaining(),
  };
}

async function sentThisWeek(deps: Deps, userId: string): Promise<number> {
  const [row] = await deps.db
    .select({ n: count() })
    .from(intros)
    .where(and(eq(intros.fromUser, userId), gt(intros.createdAt, addDays(deps.now(), -7))));
  return row?.n ?? 0;
}

export type Contact = { full_name: string; email: string };

export type IntroView = {
  intro_id: string;
  direction: "sent" | "received";
  status: IntroStatus;
  first_name: string;
  /** The other person's card as it was when the intro was requested. Untrusted. */
  card: CardFields;
  /** Written by the requester. Untrusted when direction is "received". */
  note: string;
  created_at: string;
  /** Present only once the intro is accepted. */
  contact?: Contact;
};

export async function listIntros(
  deps: Deps,
  userId: string,
  input: { direction?: "sent" | "received" | "all" | undefined },
): Promise<{ intros: IntroView[] }> {
  const direction = input.direction ?? "all";
  const mineSent = eq(intros.fromUser, userId);
  const mineReceived = eq(intros.toUser, userId);
  const rows = await deps.db
    .select()
    .from(intros)
    .where(
      direction === "sent"
        ? mineSent
        : direction === "received"
          ? mineReceived
          : or(mineSent, mineReceived),
    )
    .orderBy(desc(intros.createdAt))
    .limit(50);
  if (rows.length === 0) return { intros: [] };

  const otherIds = [...new Set(rows.map((r) => (r.fromUser === userId ? r.toUser : r.fromUser)))];
  const others = await deps.db.select().from(users).where(inArray(users.id, otherIds));
  const byId = new Map(others.map((u) => [u.id, u]));
  const now = deps.now();

  const views: IntroView[] = [];
  for (const row of rows) {
    const sent = row.fromUser === userId;
    const other = byId.get(sent ? row.toUser : row.fromUser);
    if (!other) continue;
    const status = effectiveIntroStatus(row, now);
    views.push({
      intro_id: toExternalId("intro", row.id),
      direction: sent ? "sent" : "received",
      status,
      first_name: other.firstName,
      card: sent ? row.toCardSnapshot : row.fromCardSnapshot,
      note: row.note,
      created_at: row.createdAt.toISOString(),
      ...(status === "accepted"
        ? { contact: { full_name: other.fullName, email: other.email } }
        : {}),
    });
  }
  return { intros: views };
}

export type RespondResult = { status: "accepted" | "declined"; contact?: Contact };

export async function respondToIntro(
  deps: Deps,
  userId: string,
  input: { intro_id: string; action: "accept" | "decline" },
): Promise<RespondResult> {
  const notFound = () =>
    new ToolError("not_found", "No such introduction. Use list_intros to see yours.");
  const introId = fromExternalId("intro", input.intro_id);
  if (!introId) throw notFound();

  const now = deps.now();
  const status = input.action === "accept" ? ("accepted" as const) : ("declined" as const);

  // The state machine lives in this WHERE clause: only the recipient can move
  // an unexpired pending intro, and only once.
  const [updated] = await deps.db
    .update(intros)
    .set({ status, respondedAt: now })
    .where(
      and(
        eq(intros.id, introId),
        eq(intros.toUser, userId),
        eq(intros.status, "pending"),
        gt(intros.expiresAt, now),
      ),
    )
    .returning();

  if (!updated) {
    const [existing] = await deps.db.select().from(intros).where(eq(intros.id, introId)).limit(1);
    // Do not reveal intros between other people.
    if (!existing || (existing.fromUser !== userId && existing.toUser !== userId)) throw notFound();
    if (existing.toUser !== userId) {
      throw new ToolError(
        "not_allowed",
        "Only the person who received the request can respond to it.",
      );
    }
    const current = effectiveIntroStatus(existing, now);
    throw new ToolError(
      "not_allowed",
      `This introduction is already ${current} and can no longer be changed.`,
    );
  }

  if (status === "declined") {
    await track(deps, userId, "intro.declined");
    return { status };
  }

  const people = await deps.db
    .select()
    .from(users)
    .where(inArray(users.id, [updated.fromUser, updated.toUser]));
  const requester = people.find((u) => u.id === updated.fromUser);
  const recipient = people.find((u) => u.id === updated.toUser);
  if (!requester || !recipient) throw new Error("intro party missing");

  await deps.mailer.send({
    kind: "introduction",
    introId: updated.id,
    requester: {
      fullName: requester.fullName,
      email: requester.email,
      card: updated.fromCardSnapshot,
    },
    recipient: {
      fullName: recipient.fullName,
      email: recipient.email,
      card: updated.toCardSnapshot,
    },
    note: updated.note,
  });
  await track(deps, userId, "intro.accepted");
  return { status, contact: { full_name: requester.fullName, email: requester.email } };
}
