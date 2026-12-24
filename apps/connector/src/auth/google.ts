import { resetJwksCache, verifyRs256 } from "./jwt";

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

/** Test hook: forget cached signing keys. */
export function resetGoogleKeyCache(): void {
  resetJwksCache();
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
  const claims = await verifyRs256(fetcher, idToken, { jwksUrl: GOOGLE.jwks, now: expected.now });
  if (!claims) throw invalid();
  if (!GOOGLE.issuers.includes(claims.iss as (typeof GOOGLE.issuers)[number])) throw invalid();
  if (claims.aud !== expected.clientId) throw invalid();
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
