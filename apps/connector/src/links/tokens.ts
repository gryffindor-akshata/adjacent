/**
 * Signed tokens for links in emails: accept or decline an introduction, answer
 * "was this useful?", unsubscribe. The token is the only credential, so it is
 * HMAC-signed, expires, and names exactly one action for one person.
 *
 *   token = base64url(JSON payload) "." base64url(HMAC-SHA256(secret, payload part))
 */

export type LinkPayload =
  /** `n` is a single-use nonce whose hash is stored on the intro row. */
  | { k: "intro"; id: string; a: "accept" | "decline"; n: string; e: number }
  | { k: "feedback"; id: string; u: string; v: 0 | 1; e: number }
  | { k: "unsub"; u: string; t: "digest" | "alerts"; e: number };

const encoder = new TextEncoder();

function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const padded = value
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(Math.ceil(value.length / 4) * 4, "=");
    return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

async function key(secret: string): Promise<CryptoKey> {
  if (secret.length < 32) throw new Error("LINK_SECRET must be at least 32 characters");
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function signLink(secret: string, payload: LinkPayload): Promise<string> {
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign("HMAC", await key(secret), encoder.encode(body));
  return `${body}.${toBase64Url(signature)}`;
}

/**
 * Returns the payload if the signature is valid and the token has not expired,
 * otherwise null. The signature is checked before the payload is parsed, and
 * with the platform's constant-time verify.
 */
export async function verifyLink(
  secret: string,
  token: string,
  now: Date,
): Promise<LinkPayload | null> {
  const [body, signature, ...rest] = token.split(".");
  if (!body || !signature || rest.length > 0 || token.length > 1024) return null;
  const signatureBytes = fromBase64Url(signature);
  if (!signatureBytes) return null;
  const valid = await crypto.subtle.verify(
    "HMAC",
    await key(secret),
    signatureBytes,
    encoder.encode(body),
  );
  if (!valid) return null;

  const bodyBytes = fromBase64Url(body);
  if (!bodyBytes) return null;
  let payload: LinkPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(bodyBytes)) as LinkPayload;
  } catch {
    return null;
  }
  if (typeof payload.e !== "number" || payload.e * 1000 <= now.getTime()) return null;
  if (payload.k !== "intro" && payload.k !== "feedback" && payload.k !== "unsub") return null;
  return payload;
}

export const seconds = (date: Date): number => Math.floor(date.getTime() / 1000);
