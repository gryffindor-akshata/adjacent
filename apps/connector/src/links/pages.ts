import type { CardFields } from "@adjacent/db";
import { escapeHtml } from "../auth/pages";
import {
  applyIntroLink,
  previewIntroLink,
  recordFeedback,
  unsubscribe,
} from "../core/link-actions";
import type { Deps } from "../ports";
import { verifyLink } from "./tokens";

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 10vh auto; padding: 0 1.25rem; }
  h1 { font-size: 1.4rem; line-height: 1.3; }
  .box { border: 1px solid #8884; border-radius: 10px; padding: 0.9rem 1.1rem; margin: 1rem 0; }
  .box p { margin: 0 0 0.6rem; }
  button { font: inherit; padding: 0.6rem 1.2rem; border-radius: 8px; border: 1px solid #1a56db; background: #1a56db; color: #fff; cursor: pointer; }
  small { opacity: 0.75; }
`;

function page(status: number, title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
${body}
</body>
</html>`;
  return new Response(html, { status, headers: HEADERS });
}

const para = (text: string) => `<p>${escapeHtml(text)}</p>`;
const confirmForm = (label: string) =>
  `<form method="post"><button>${escapeHtml(label)}</button></form>`;

function cardBox(card: CardFields, note: string): string {
  const row = (label: string, value: string) =>
    `<p><strong>${label}</strong><br>${escapeHtml(value)}</p>`;
  return `<div class="box">${row("Their note", note)}${row("Exploring", card.exploring)}${row("Looking for", card.looking_for)}${row("Offering", card.offering)}</div>`;
}

const INVALID = () =>
  page(
    400,
    "This link is no longer valid",
    para(
      "It may have expired or already been used. You can still manage introductions from your assistant.",
    ),
  );

const closed = (status: "accepted" | "declined" | "expired") =>
  page(
    200,
    `This introduction was already ${status}`,
    para("Nothing was changed. You can see your introductions from your assistant."),
  );

export type LinkContext = { deps: Deps; secret: string };

/**
 * Pages behind the links in our emails:
 *
 *   /i/<token>  accept or decline an introduction
 *   /f/<token>  answer "was this useful?"
 *   /u/<token>  unsubscribe from one kind of email
 *
 * GET only ever shows a confirmation page. The change happens on POST. Mail
 * security scanners and link previews fetch every URL in a message, and a GET
 * that accepted an introduction would hand a stranger someone's email address.
 * The one exception to "confirm first" is unsubscribe by POST with no page,
 * which is what RFC 8058 one-click unsubscribe requires of us.
 *
 * Returns null for any other path.
 */
export async function handleLinks(request: Request, ctx: LinkContext): Promise<Response | null> {
  const match = /^\/([ifu])\/([^/]+)$/.exec(new URL(request.url).pathname);
  if (!match) return null;
  const [, kind, token] = match;
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  }
  const link = await verifyLink(ctx.secret, token ?? "", ctx.deps.now());
  const expected = { i: "intro", f: "feedback", u: "unsub" }[kind as "i" | "f" | "u"];
  if (!link || link.k !== expected) return INVALID();
  const post = request.method === "POST";

  if (link.k === "intro") {
    if (!post) {
      const preview = await previewIntroLink(ctx.deps, link);
      if (preview.state === "invalid") return INVALID();
      if (preview.state === "closed") return closed(preview.status);
      const who = preview.requesterFirstName;
      return preview.action === "accept"
        ? page(
            200,
            `Accept an introduction to ${who}?`,
            `${cardBox(preview.card, preview.note)}${para(`If you accept, ${who} receives your full name and email address, and you receive theirs.`)}${confirmForm("Accept introduction")}`,
          )
        : page(
            200,
            `Decline the introduction to ${who}?`,
            `${cardBox(preview.card, preview.note)}${para(`${who} will see that the request was declined. Nothing else is shared.`)}${confirmForm("Decline")}`,
          );
    }
    const result = await applyIntroLink(ctx.deps, link);
    if (result.state === "invalid") return INVALID();
    if (result.state === "closed") return closed(result.status);
    if (result.state === "declined")
      return page(200, "Declined", para("No contact details were shared."));
    return page(
      200,
      "You are introduced",
      `${para(`You can reach ${result.contact.full_name} at ${result.contact.email}. We have emailed you both.`)}`,
    );
  }

  if (link.k === "feedback") {
    if (!post) {
      return page(
        200,
        link.v === 1
          ? "Record that this introduction was useful?"
          : "Record that this introduction was not useful?",
        confirmForm("Confirm"),
      );
    }
    const outcome = await recordFeedback(ctx.deps, link);
    if (outcome === "invalid") return INVALID();
    return page(
      200,
      "Thank you",
      para(
        outcome === "already"
          ? "Your earlier answer was already recorded."
          : "Your answer was recorded.",
      ),
    );
  }

  // Unsubscribe. POST without a prior GET is the one-click path used by mail clients.
  if (!post) {
    const what = link.t === "digest" ? "the weekly email" : "new-match alerts";
    return page(
      200,
      `Unsubscribe from ${what}?`,
      `${para("Emails about introductions you request or receive are not affected.")}${confirmForm("Unsubscribe")}`,
    );
  }
  if (!(await unsubscribe(ctx.deps, link))) return INVALID();
  return page(200, "Unsubscribed", para("You will not receive these emails again."));
}
