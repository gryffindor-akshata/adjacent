import type { CardFields } from "@adjacent/db";
import { escapeHtml } from "../auth/pages";
import {
  adminStats,
  flaggedCards,
  liveCards,
  resolveFlaggedCard,
  suggestMatch,
} from "../core/admin";
import type { Deps } from "../ports";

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
  body { font: 15px/1.45 system-ui, sans-serif; max-width: 60rem; margin: 2rem auto; padding: 0 1rem; }
  h1 { font-size: 1.3rem; } h2 { font-size: 1.1rem; margin-top: 2rem; }
  table { border-collapse: collapse; width: 100%; } td, th { border: 1px solid #8884; padding: 6px 8px; vertical-align: top; text-align: left; }
  .stats td { text-align: right; } code { font-size: 12px; }
  button { font: inherit; padding: 4px 10px; } input[type=text] { font: inherit; width: 100%; box-sizing: border-box; }
  .note { padding: 8px 12px; border: 1px solid #8886; border-radius: 6px; }
`;

function page(status: number, body: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Adjacent admin</title><style>${STYLE}</style></head><body><h1>Adjacent admin</h1>${body}</body></html>`,
    { status, headers: HEADERS },
  );
}

/** A per-admin, per-day token. Access's cookie rides along on cross-site posts; this does not. */
export async function csrfToken(
  secret: string,
  admin: string,
  now: Date,
  dayOffset = 0,
): Promise<string> {
  const day = Math.floor(now.getTime() / 86_400_000) + dayOffset;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`admin-csrf:${admin}:${day}`),
  );
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
}

function cardCell(card: CardFields): string {
  return `<strong>Exploring</strong> ${escapeHtml(card.exploring)}<br><strong>Looking for</strong> ${escapeHtml(card.looking_for)}<br><strong>Offering</strong> ${escapeHtml(card.offering)}`;
}

export type AdminContext = { deps: Deps; admin: string; secret: string };

/**
 * Admin pages. The caller has already established who the admin is.
 *
 *   GET  /admin                      numbers, cards held for review, live cards
 *   POST /admin/cards/<id>/restore   put a held card back in search
 *   POST /admin/cards/<id>/reject    reject a held card
 *   POST /admin/match                suggest two founders to each other
 *
 * Everything written by users is escaped. Returns null for other paths.
 */
export async function handleAdmin(request: Request, ctx: AdminContext): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/admin" && !url.pathname.startsWith("/admin/")) return null;
  const now = ctx.deps.now();

  if (request.method === "GET" && url.pathname === "/admin") {
    const [stats, held, live, csrf] = await Promise.all([
      adminStats(ctx.deps),
      flaggedCards(ctx.deps),
      liveCards(ctx.deps),
      csrfToken(ctx.secret, ctx.admin, now),
    ]);
    const hidden = `<input type="hidden" name="csrf" value="${csrf}">`;
    const notice = url.searchParams.get("done");
    const useful = stats.usefulAnswered
      ? `${stats.usefulYes} of ${stats.usefulAnswered}`
      : "no answers yet";

    const heldRows = held
      .map(
        (
          c,
        ) => `<tr><td>${escapeHtml(c.firstName)}<br><code>${escapeHtml(c.email)}</code></td><td>${cardCell(c.card)}</td>
<td>${c.reports.map((r) => `${escapeHtml(r.reason)}${r.details ? `: ${escapeHtml(r.details)}` : ""}`).join("<br>")}</td>
<td><form method="post" action="/admin/cards/${c.id}/restore">${hidden}<button>Restore</button></form>
<form method="post" action="/admin/cards/${c.id}/reject">${hidden}<button>Reject</button></form></td></tr>`,
      )
      .join("");
    const liveRows = live
      .map(
        (c) =>
          `<tr><td><code>${c.id}</code></td><td>${escapeHtml(c.firstName)}<br><code>${escapeHtml(c.email)}</code></td><td>${cardCell(c.card)}</td></tr>`,
      )
      .join("");

    return page(
      200,
      `${notice ? `<p class="note">${escapeHtml(notice)}</p>` : ""}
<p>Signed in as ${escapeHtml(ctx.admin)}.</p>
<table class="stats"><tr><th>Users</th><th>Live cards</th><th>Held for review</th><th>Pending intros</th><th>Accepted intros</th><th>Rated useful by recipient</th></tr>
<tr><td>${stats.users}</td><td>${stats.activeCards}</td><td>${stats.flaggedCards}</td><td>${stats.pendingIntros}</td><td>${stats.acceptedIntros}</td><td>${useful}</td></tr></table>
<h2>Held for review (${held.length})</h2>
${held.length ? `<table><tr><th>Owner</th><th>Card</th><th>Reports</th><th></th></tr>${heldRows}</table>` : "<p>Nothing is waiting.</p>"}
<h2>Suggest a match</h2>
<p>Both founders get the ordinary "you have a new match" email and see each other, with this reason, in their next search. No introduction is created for them.</p>
<form method="post" action="/admin/match">${hidden}
<p><label>Card ID <input type="text" name="card_a" required></label></p>
<p><label>Card ID <input type="text" name="card_b" required></label></p>
<p><label>Reason shown to both (one plain sentence, up to 160 characters, addressed to "you") <input type="text" name="reason" maxlength="160" required></label></p>
<button>Suggest</button></form>
<h2>Live cards (${live.length})</h2>
<table><tr><th>Card ID</th><th>Owner</th><th>Card</th></tr>${liveRows}</table>`,
    );
  }

  if (request.method !== "POST") return page(405, "<p>Method not allowed.</p>");

  // Same-origin posts only, and only with this admin's token for today or yesterday.
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return page(403, "<p>Cross-site request refused.</p>");
  const form = await request.formData();
  const supplied = String(form.get("csrf") ?? "");
  const valid = [
    await csrfToken(ctx.secret, ctx.admin, now),
    await csrfToken(ctx.secret, ctx.admin, now, -1),
  ];
  if (!valid.includes(supplied))
    return page(403, "<p>This form has expired. Go back and reload the page.</p>");

  const back = (message: string) =>
    new Response(null, {
      status: 303,
      headers: {
        location: `/admin?done=${encodeURIComponent(message)}`,
        "cache-control": "no-store",
      },
    });

  const review = /^\/admin\/cards\/([0-9a-f-]{36})\/(restore|reject)$/.exec(url.pathname);
  if (review) {
    const [, cardId = "", decision] = review;
    const ok = await resolveFlaggedCard(
      ctx.deps,
      cardId,
      decision as "restore" | "reject",
      ctx.admin,
    );
    return back(
      ok
        ? `Card ${decision === "restore" ? "restored" : "rejected"}.`
        : "That card is no longer held for review.",
    );
  }

  if (url.pathname === "/admin/match") {
    const result = await suggestMatch(
      ctx.deps,
      String(form.get("card_a") ?? "").trim(),
      String(form.get("card_b") ?? "").trim(),
      String(form.get("reason") ?? ""),
    );
    const messages = {
      suggested: "Match suggested. Both founders have been emailed.",
      not_found: "One of those cards is not live. Check the IDs.",
      same_owner: "Those two cards belong to the same person.",
      bad_reason:
        "The reason must be one plain sentence of 10 to 160 characters with no links or markup.",
    };
    return back(messages[result]);
  }

  return page(404, "<p>Not found.</p>");
}
