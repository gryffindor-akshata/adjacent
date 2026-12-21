import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

/** Everything interpolated into these pages goes through this. Client names are attacker-chosen. */
export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 10vh auto; padding: 0 1.25rem; }
  h1 { font-size: 1.4rem; line-height: 1.3; }
  .box { border: 1px solid #8884; border-radius: 10px; padding: 0.9rem 1.1rem; margin: 1rem 0; }
  .warn { border-color: #c80; }
  ul { padding-left: 1.2rem; }
  .actions { display: flex; gap: 0.75rem; margin-top: 1.5rem; }
  button { font: inherit; padding: 0.6rem 1.2rem; border-radius: 8px; border: 1px solid #8886; cursor: pointer; }
  button.primary { background: #1a56db; color: #fff; border-color: #1a56db; }
  small { opacity: 0.75; }
`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
${body}
</body>
</html>`;
}

/**
 * The consent page. It must show the client's name, where access is sent, and
 * whether that name is verified, because any app can register itself and
 * choose its own name (MCP security best practices, confused deputy).
 */
export function consentPage(details: ConsentDescription, handle: string): string {
  const name = escapeHtml(details.clientName);
  const origin = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself, so its name is not verified.";
  const loopback = details.redirectIsLoopback
    ? `<div class="box warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</div>`
    : "";

  return page(
    `Connect ${details.clientName} to Adjacent`,
    `<h1>Connect ${name} to Adjacent?</h1>
<p>${origin} Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${loopback}
<div class="box">
  <p>If you continue, ${name} will be able to:</p>
  <ul>
    <li>Publish and edit your card</li>
    <li>Search for founders working on something similar</li>
    <li>Request and answer introductions for you</li>
  </ul>
</div>
<p><small>You will sign in with Google next. Adjacent receives your name and email address.
Other people see only your first name and your card, until you accept an introduction.</small></p>
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <div class="actions">
    <button class="primary" name="decision" value="approve">Continue with Google</button>
    <button name="decision" value="deny">Cancel</button>
  </div>
</form>`,
  );
}

export function messagePage(title: string, message: string): string {
  return page(title, `<h1>${escapeHtml(title)}</h1>\n<p>${escapeHtml(message)}</p>`);
}
