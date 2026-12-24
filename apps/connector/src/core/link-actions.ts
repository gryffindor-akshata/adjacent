import type { CardFields } from "@adjacent/db";
import { intros, users } from "@adjacent/db";
import { and, eq, isNull } from "drizzle-orm";
import type { LinkPayload } from "../links/tokens";
import type { Deps } from "../ports";
import { ToolError } from "./errors";
import { effectiveIntroStatus, respondToIntro } from "./intros";
import { sha256Hex, track } from "./shared";

type IntroLink = Extract<LinkPayload, { k: "intro" }>;
type FeedbackLink = Extract<LinkPayload, { k: "feedback" }>;
type UnsubLink = Extract<LinkPayload, { k: "unsub" }>;

export type IntroPreview =
  | {
      state: "open";
      action: "accept" | "decline";
      requesterFirstName: string;
      card: CardFields;
      note: string;
    }
  | { state: "closed"; status: "accepted" | "declined" | "expired" }
  | { state: "invalid" };

async function introForLink(deps: Deps, link: IntroLink) {
  const [intro] = await deps.db.select().from(intros).where(eq(intros.id, link.id)).limit(1);
  // The signature proves we issued the token; the nonce ties it to this
  // particular request, so a token for a deleted and recreated row is useless.
  if (!intro || intro.linkNonceHash !== (await sha256Hex(link.n))) return null;
  return intro;
}

/** What the confirm page should show. Reads only: safe for mail scanners that fetch links. */
export async function previewIntroLink(deps: Deps, link: IntroLink): Promise<IntroPreview> {
  const intro = await introForLink(deps, link);
  if (!intro) return { state: "invalid" };
  const status = effectiveIntroStatus(intro, deps.now());
  if (status !== "pending") return { state: "closed", status };
  const [requester] = await deps.db
    .select()
    .from(users)
    .where(eq(users.id, intro.fromUser))
    .limit(1);
  if (!requester) return { state: "invalid" };
  return {
    state: "open",
    action: link.a,
    requesterFirstName: requester.firstName,
    card: intro.fromCardSnapshot,
    note: intro.note,
  };
}

export type IntroLinkResult =
  | { state: "accepted"; contact: { full_name: string; email: string } }
  | { state: "declined" }
  | { state: "closed"; status: "accepted" | "declined" | "expired" }
  | { state: "invalid" };

/** Applies an accept or decline from an emailed link, as the intro's recipient. */
export async function applyIntroLink(deps: Deps, link: IntroLink): Promise<IntroLinkResult> {
  const intro = await introForLink(deps, link);
  if (!intro) return { state: "invalid" };
  try {
    // Same state machine as the tool: one pending, unexpired intro, moved once.
    const result = await respondToIntro(deps, intro.toUser, {
      intro_id: `intro_${intro.id.replaceAll("-", "")}`,
      action: link.a,
    });
    return result.contact ? { state: "accepted", contact: result.contact } : { state: "declined" };
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    const [current] = await deps.db.select().from(intros).where(eq(intros.id, intro.id)).limit(1);
    if (!current) return { state: "invalid" };
    const status = effectiveIntroStatus(current, deps.now());
    return status === "pending" ? { state: "invalid" } : { state: "closed", status };
  }
}

/** Records "was this useful?" from one party. The first answer stands. */
export async function recordFeedback(
  deps: Deps,
  link: FeedbackLink,
): Promise<"recorded" | "already" | "invalid"> {
  const [intro] = await deps.db.select().from(intros).where(eq(intros.id, link.id)).limit(1);
  if (intro?.status !== "accepted") return "invalid";
  const useful = link.v === 1;
  if (link.u === intro.toUser) {
    const updated = await deps.db
      .update(intros)
      .set({ feedbackUseful: useful })
      .where(and(eq(intros.id, intro.id), isNull(intros.feedbackUseful)))
      .returning({ id: intros.id });
    if (updated.length === 0) return "already";
    await track(deps, link.u, "intro.feedback", { useful, role: "recipient" });
    return "recorded";
  }
  if (link.u === intro.fromUser) {
    const updated = await deps.db
      .update(intros)
      .set({ feedbackRequesterUseful: useful })
      .where(and(eq(intros.id, intro.id), isNull(intros.feedbackRequesterUseful)))
      .returning({ id: intros.id });
    if (updated.length === 0) return "already";
    await track(deps, link.u, "intro.feedback", { useful, role: "requester" });
    return "recorded";
  }
  return "invalid";
}

export async function unsubscribe(deps: Deps, link: UnsubLink): Promise<boolean> {
  const set = link.t === "digest" ? { digestOptOut: true } : { alertsOptOut: true };
  const updated = await deps.db
    .update(users)
    .set(set)
    .where(eq(users.id, link.u))
    .returning({ id: users.id });
  if (updated.length === 0) return false;
  await track(deps, link.u, "email.unsubscribed", { type: link.t });
  return true;
}
