import type { CardFields } from "@adjacent/db";
import { escapeHtml } from "../auth/pages";
import { type LinkPayload, seconds } from "../links/tokens";
import type { Email } from "../ports";

export type OutgoingEmail = {
  to: string;
  subject: string;
  text: string;
  html: string;
  replyTo?: string;
  headers?: Record<string, string>;
  /** Stable per logical email, so a retried job cannot deliver twice. */
  idempotencyKey: string;
};

export type RenderContext = {
  /** Origin of the deployed Worker, no trailing slash. */
  baseUrl: string;
  productName: string;
  now: Date;
  sign(payload: LinkPayload): Promise<string>;
};

const DAY = 86_400;

/**
 * Subjects are assembled from our own words plus a first name. Names are
 * already reduced to letters at sign-in; this also strips anything that could
 * break out of a header.
 */
const headerSafe = (value: string) => value.replace(/[\r\n\t]+/g, " ").slice(0, 80);

function cardText(card: CardFields): string {
  return [
    `Exploring: ${card.exploring}`,
    `Looking for: ${card.looking_for}`,
    `Offering: ${card.offering}`,
  ].join("\n");
}

function cardHtml(card: CardFields): string {
  const row = (label: string, value: string) =>
    `<p style="margin:0 0 8px"><strong>${label}</strong><br>${escapeHtml(value)}</p>`;
  return `<div style="border:1px solid #ddd;border-radius:8px;padding:12px 14px;margin:12px 0">${row("Exploring", card.exploring)}${row("Looking for", card.looking_for)}${row("Offering", card.offering)}</div>`;
}

function layout(paragraphs: string[], footer: string): string {
  return `<div style="font:16px/1.5 system-ui,sans-serif;max-width:34rem;color:#111">${paragraphs.join("")}<p style="font-size:13px;color:#666;margin-top:24px">${footer}</p></div>`;
}

const p = (html: string) => `<p style="margin:0 0 12px">${html}</p>`;
const button = (href: string, label: string) =>
  `<a href="${escapeHtml(href)}" style="display:inline-block;padding:10px 18px;border-radius:8px;background:#1a56db;color:#fff;text-decoration:none;margin-right:8px">${label}</a>`;
const link = (href: string, label: string) => `<a href="${escapeHtml(href)}">${label}</a>`;

/**
 * Turns one logical email into the messages to send. Everything written by a
 * user is HTML-escaped in the HTML part and appears verbatim only in the text
 * part, where there is nothing to inject into.
 */
export async function renderEmail(email: Email, ctx: RenderContext): Promise<OutgoingEmail[]> {
  const name = ctx.productName;
  const why = `You are receiving this because you have an account with ${name}.`;

  switch (email.kind) {
    case "intro_request": {
      const expires = seconds(new Date(email.expiresAt));
      const base = { k: "intro" as const, id: email.introId, n: email.linkNonce, e: expires };
      const accept = `${ctx.baseUrl}/i/${await ctx.sign({ ...base, a: "accept" })}`;
      const decline = `${ctx.baseUrl}/i/${await ctx.sign({ ...base, a: "decline" })}`;
      const from = email.requesterFirstName;
      const note =
        "Your name and email address are shared with them only if you accept. Declining shares nothing. You can also answer from your assistant.";
      return [
        {
          to: email.to,
          subject: headerSafe(`${from} would like an introduction`),
          idempotencyKey: `intro-request:${email.introId}`,
          text: [
            `Hi ${email.recipientFirstName},`,
            `${from} found your card on ${name} and would like to be introduced.`,
            `Their note:\n${email.note}`,
            `Their card:\n${cardText(email.requesterCard)}`,
            `Accept: ${accept}\nDecline: ${decline}`,
            note,
            `This request expires on ${email.expiresAt.slice(0, 10)}.`,
          ].join("\n\n"),
          html: layout(
            [
              p(`Hi ${escapeHtml(email.recipientFirstName)},`),
              p(`${escapeHtml(from)} found your card on ${name} and would like to be introduced.`),
              p(`<strong>Their note</strong><br>${escapeHtml(email.note)}`),
              cardHtml(email.requesterCard),
              p(`${button(accept, "Accept")} ${link(decline, "Decline")}`),
              p(note),
            ],
            `This request expires on ${email.expiresAt.slice(0, 10)}. ${why}`,
          ),
        },
      ];
    }

    case "introduction": {
      const make = (
        me: typeof email.requester,
        other: typeof email.requester,
        iAsked: boolean,
      ): OutgoingEmail => {
        const opener = iAsked
          ? `${other.fullName} accepted your introduction request.`
          : `You accepted an introduction to ${other.fullName}.`;
        return {
          to: me.email,
          subject: headerSafe(`Introduction: you and ${other.fullName}`),
          replyTo: other.email,
          idempotencyKey: `introduction:${email.introId}:${iAsked ? "requester" : "recipient"}`,
          text: [
            opener,
            `You can reach them at ${other.email}, or just reply to this email.`,
            `The note that started this:\n${email.note}`,
            `Their card:\n${cardText(other.card)}`,
          ].join("\n\n"),
          html: layout(
            [
              p(escapeHtml(opener)),
              p(
                `You can reach them at <strong>${escapeHtml(other.email)}</strong>, or just reply to this email.`,
              ),
              p(`<strong>The note that started this</strong><br>${escapeHtml(email.note)}`),
              cardHtml(other.card),
            ],
            why,
          ),
        };
      };
      return [
        make(email.requester, email.recipient, true),
        make(email.recipient, email.requester, false),
      ];
    }

    case "match_alert": {
      const unsub = `${ctx.baseUrl}/u/${await ctx.sign({ k: "unsub", u: email.userId, t: "alerts", e: seconds(ctx.now) + 365 * DAY })}`;
      const body = `Someone working on something close to your card has joined ${name}. Ask your assistant to find matches to see them.`;
      return [
        {
          to: email.to,
          subject: "You have a new match",
          idempotencyKey: `match-alert:${email.userId}:${ctx.now.toISOString().slice(0, 10)}`,
          headers: unsubscribeHeaders(unsub),
          text: [`Hi ${email.firstName},`, body, `Stop these alerts: ${unsub}`].join("\n\n"),
          html: layout(
            [p(`Hi ${escapeHtml(email.firstName)},`), p(body)],
            `${why} ${link(unsub, "Stop these alerts")}.`,
          ),
        },
      ];
    }

    case "digest": {
      const unsub = `${ctx.baseUrl}/u/${await ctx.sign({ k: "unsub", u: email.userId, t: "digest", e: seconds(ctx.now) + 365 * DAY })}`;
      const lines: string[] = [];
      if (email.pendingRequests > 0) {
        lines.push(
          `You have ${email.pendingRequests} introduction request${email.pendingRequests === 1 ? "" : "s"} waiting. Ask your assistant to list your introductions.`,
        );
      }
      if (email.cardExpiresOn) {
        lines.push(
          `Your card expires on ${email.cardExpiresOn}. Ask your assistant to renew it to stay visible.`,
        );
      }
      return [
        {
          to: email.to,
          subject: `Your week on ${name}`,
          idempotencyKey: `digest:${email.userId}:${ctx.now.toISOString().slice(0, 10)}`,
          headers: unsubscribeHeaders(unsub),
          text: [
            `Hi ${email.firstName},`,
            ...lines,
            `Unsubscribe from this weekly email: ${unsub}`,
          ].join("\n\n"),
          html: layout(
            [p(`Hi ${escapeHtml(email.firstName)},`), ...lines.map(p)],
            `${why} ${link(unsub, "Unsubscribe")}.`,
          ),
        },
      ];
    }

    case "feedback": {
      const base = {
        k: "feedback" as const,
        id: email.introId,
        u: email.userId,
        e: seconds(ctx.now) + 30 * DAY,
      };
      const yes = `${ctx.baseUrl}/f/${await ctx.sign({ ...base, v: 1 })}`;
      const no = `${ctx.baseUrl}/f/${await ctx.sign({ ...base, v: 0 })}`;
      const question = `A week ago you were introduced to ${email.otherFirstName}. Was it useful?`;
      return [
        {
          to: email.to,
          subject: headerSafe(`Was your introduction to ${email.otherFirstName} useful?`),
          idempotencyKey: `feedback:${email.introId}:${email.userId}`,
          text: [
            `Hi ${email.firstName},`,
            question,
            `Yes: ${yes}\nNo: ${no}`,
            "One click, and it helps us make better introductions.",
          ].join("\n\n"),
          html: layout(
            [
              p(`Hi ${escapeHtml(email.firstName)},`),
              p(escapeHtml(question)),
              p(`${button(yes, "Yes")} ${button(no, "No")}`),
            ],
            `One click, and it helps us make better introductions. ${why}`,
          ),
        },
      ];
    }
  }
}

/** RFC 8058 one-click unsubscribe: mail clients show their own unsubscribe button and POST to the link. */
function unsubscribeHeaders(url: string): Record<string, string> {
  return { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
}
