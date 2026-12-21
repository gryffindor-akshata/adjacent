/**
 * Google OpenID Connect, used only to learn who the user is. Nothing here
 * keeps Google tokens: after the ID token is verified they are discarded.
 */

export const GOOGLE = {
  authorize: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  jwks: "https://www.googleapis.com/oauth2/v3/certs",
  issuers: ["https://accounts.google.com", "accounts.google.com"],
} as const;

export type GoogleIdentity = {
  sub: string;
  email: string;
  name: string | undefined;
  givenName: string | undefined;
};

/** A sign-in failure that is safe to show to the person signing in. */
export class SignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInError";
  }
}

const base64url = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

function fromBase64url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function s256(verifier: string): Promise<string> {
  return base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
}

export async function googleAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  verifier: string;
}): Promise<string> {
  const url = new URL(GOOGLE.authorize);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    scope: "openid email profile",
    state: input.state,
    nonce: input.nonce,
    code_challenge: await s256(input.verifier),
    code_challenge_method: "S256",
    // Always let the person pick the account; founders often have several.
    prompt: "select_account",
  }).toString();
  return url.toString();
}

/** Exchanges the authorization code and returns the raw ID token. */
export async function exchangeCode(
  fetcher: typeof fetch,
  input: {
    code: string;
    verifier: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  },
): Promise<string> {
  const response = await fetcher(GOOGLE.token, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      code_verifier: input.verifier,
      client_id: input.clientId,
      client_secret: input.clientSecret,
      redirect_uri: input.redirectUri,
    }),
  });
  if (!response.ok)
    throw new SignInError("Google sign-in could not be completed. Please try again.");
  const body = (await response.json()) as { id_token?: unknown };
  if (typeof body.id_token !== "string") {
    throw new SignInError("Google sign-in could not be completed. Please try again.");
  }
  return body.id_token;
}

type Jwk = JsonWebKey & { kid?: string };
type KeyCache = { keys: Map<string, CryptoKey>; fetchedAt: number };

// Per-isolate cache of Google's signing keys. They rotate every few days.
let keyCache: KeyCache | null = null;
const KEY_CACHE_MS = 60 * 60 * 1000;
const KEY_REFETCH_MIN_MS = 30 * 1000;

async function signingKey(
  fetcher: typeof fetch,
  kid: string,
  now: number,
): Promise<CryptoKey | undefined> {
  const fresh = keyCache && now - keyCache.fetchedAt < KEY_CACHE_MS;
  const cached = keyCache?.keys.get(kid);
  if (fresh && cached) return cached;
  // An unknown key ID triggers a refetch, but not more than once per 30 seconds,
  // so forged tokens cannot make us hammer Google.
  if (keyCache && !cached && now - keyCache.fetchedAt < KEY_REFETCH_MIN_MS) return undefined;

  const response = await fetcher(GOOGLE.jwks);
  if (!response.ok) return cached;
  const { keys } = (await response.json()) as { keys: Jwk[] };
  const imported = new Map<string, CryptoKey>();
  for (const jwk of keys) {
    if (!jwk.kid || jwk.kty !== "RSA") continue;
    imported.set(
      jwk.kid,
      await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      ),
    );
  }
  keyCache = { keys: imported, fetchedAt: now };
  return imported.get(kid);
}

/** Test hook: forget cached signing keys. */
export function resetGoogleKeyCache(): void {
  keyCache = null;
}

/**
 * Verifies the ID token's signature and claims and returns the identity.
 * Every failure is the same generic SignInError: the detail is for logs, not users.
 */
export async function verifyIdToken(
  fetcher: typeof fetch,
  idToken: string,
  expected: { clientId: string; nonce: string; now: Date },
): Promise<GoogleIdentity> {
  const invalid = () => new SignInError("Google sign-in could not be verified. Please try again.");
  const [headerPart, payloadPart, signaturePart, ...rest] = idToken.split(".");
  if (!headerPart || !payloadPart || !signaturePart || rest.length > 0) throw invalid();

  let header: { alg?: string; kid?: string };
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64url(headerPart)));
    claims = JSON.parse(new TextDecoder().decode(fromBase64url(payloadPart)));
  } catch {
    throw invalid();
  }
  // Pin the algorithm: never let the token choose it.
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw invalid();

  const nowMs = expected.now.getTime();
  const key = await signingKey(fetcher, header.kid, nowMs);
  if (!key) throw invalid();
  const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    fromBase64url(signaturePart),
    signed,
  );
  if (!valid) throw invalid();

  const nowSeconds = nowMs / 1000;
  const skew = 60;
  if (!GOOGLE.issuers.includes(claims.iss as (typeof GOOGLE.issuers)[number])) throw invalid();
  if (claims.aud !== expected.clientId) throw invalid();
  if (typeof claims.exp !== "number" || claims.exp < nowSeconds - skew) throw invalid();
  if (typeof claims.iat === "number" && claims.iat > nowSeconds + skew) throw invalid();
  if (claims.nonce !== expected.nonce) throw invalid();
  if (typeof claims.sub !== "string" || typeof claims.email !== "string") throw invalid();
  if (claims.email_verified !== true) {
    throw new SignInError(
      "Your Google account's email address is not verified. Verify it with Google and try again.",
    );
  }

  return {
    sub: claims.sub,
    email: claims.email,
    name: typeof claims.name === "string" ? claims.name : undefined,
    givenName: typeof claims.given_name === "string" ? claims.given_name : undefined,
  };
}
