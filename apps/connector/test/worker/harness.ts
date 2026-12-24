import { exports } from "cloudflare:workers";
import type { Db } from "@adjacent/db";
import { type GoogleIdentity, resetGoogleKeyCache } from "../../src/auth/google";
import { DEFAULT_MATCHING, type Deps, type Sessions } from "../../src/ports";
import { oauthSessions, setRuntimeForTests } from "../../src/runtime";

export const BASE = "http://localhost:8787";
export const RESOURCE = `${BASE}/mcp`;
export const GOOGLE_CLIENT_ID = "test-google-client-id";
export const CLIENT_REDIRECT = "https://claude.ai/api/mcp/auth_callback";

const b64url = (bytes: ArrayBuffer | Uint8Array | string): string => {
  const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : new Uint8Array(bytes);
  return btoa(String.fromCharCode(...data))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
};

/** Sends a request into the Worker. The MCP handler requires a Host header. */
export function send(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("host", "localhost:8787");
  return exports.default.fetch(
    new Request(new URL(path, BASE), { ...init, headers, redirect: "manual" }),
  );
}

/** Minimal browser cookie jar, enough to carry the OAuth binding cookies between steps. */
export class Browser {
  private cookies = new Map<string, string>();

  async go(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size > 0) {
      headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    }
    const response = await send(path, { ...init, headers });
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const at = pair.indexOf("=");
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      if (/max-age=0|expires=thu, 01 jan 1970/i.test(line) || value === "")
        this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }

  post(path: string, form: Record<string, string>): Promise<Response> {
    return this.go(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form),
    });
  }
}

/** A fake Google: signs ID tokens with its own key and serves the matching JWKS. */
export async function createFakeGoogle() {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const kid = "test-key-1";

  const state = {
    /** Claims for the next ID token. `nonce` is filled in from the authorize redirect. */
    claims: {} as Record<string, unknown>,
    /** When set, the token is signed and then altered, so the signature no longer matches. */
    tamper: false,
    tokenCalls: [] as URLSearchParams[],
  };

  async function idToken(): Promise<string> {
    const header = b64url(JSON.stringify({ alg: "RS256", kid, typ: "JWT" }));
    const payload = b64url(JSON.stringify(state.claims));
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    const token = `${header}.${payload}.${b64url(signature)}`;
    if (!state.tamper) return token;
    const forged = b64url(JSON.stringify({ ...state.claims, email: "attacker@example.test" }));
    return `${header}.${forged}.${b64url(signature)}`;
  }

  const fetcher: typeof fetch = async (input, init) => {
    const url = new Request(input, init).url;
    if (url === "https://oauth2.googleapis.com/token") {
      state.tokenCalls.push(new URLSearchParams(String(init?.body)));
      return Response.json({ id_token: await idToken(), access_token: "unused" });
    }
    if (url === "https://www.googleapis.com/oauth2/v3/certs") {
      return Response.json({ keys: [{ ...publicJwk, kid, alg: "RS256", use: "sig" }] });
    }
    throw new Error(`unexpected outbound request to ${url}`);
  };

  return {
    fetcher,
    state,
    /** Sets up the identity Google will vouch for on the next sign-in. */
    willSignIn(
      person: { sub: string; email: string; name?: string; given_name?: string },
      overrides = {},
    ) {
      state.tamper = false;
      state.claims = {
        iss: "https://accounts.google.com",
        aud: GOOGLE_CLIENT_ID,
        exp: Math.floor(Date.now() / 1000) + 600,
        iat: Math.floor(Date.now() / 1000),
        email_verified: true,
        ...person,
        ...overrides,
      };
    },
  };
}

export type FakeGoogle = Awaited<ReturnType<typeof createFakeGoogle>>;

/**
 * Replaces the Worker's outside world: Google, the user table and the tool
 * dependencies. PGlite cannot run in this runtime, so tools get a database
 * that fails on use; what these tests check is that the right user reaches them.
 */
export function installRuntime(google: FakeGoogle) {
  const usersBySub = new Map<string, { id: string; identity: GoogleIdentity }>();
  const toolCalls: string[] = [];
  const captured: { sessions?: Sessions } = {};
  const limited = { users: new Set<string>(), addresses: new Set<string>() };
  const world = {
    limits: {
      user: async (userId: string) => !limited.users.has(userId),
      ip: async (address: string) => !limited.addresses.has(address),
    },
  };

  const brokenDb = new Proxy(
    {},
    {
      get: () => () => {
        throw new Error("no database in this runtime");
      },
    },
  ) as Db;

  resetGoogleKeyCache();
  setRuntimeForTests((env) => {
    const sessions = oauthSessions(env.OAUTH_PROVIDER);
    captured.sessions = sessions;
    return {
      fetch: google.fetcher,
      now: () => new Date(),
      users: {
        async upsertFromGoogle(identity) {
          const existing = usersBySub.get(identity.sub);
          const id = existing?.id ?? `user-${usersBySub.size + 1}`;
          usersBySub.set(identity.sub, { id, identity });
          return { id };
        },
      },
      toolDeps(userId): Deps {
        toolCalls.push(userId);
        const unavailable = async () => {
          throw new Error("not available in this runtime");
        };
        return {
          db: brokenDb,
          sessions,
          embedder: { model: "none", dim: 1, embed: unavailable },
          reviewer: { reviewCard: unavailable, reviewNote: unavailable },
          judge: { grade: unavailable },
          matching: DEFAULT_MATCHING,
          mailer: { send: unavailable },
          jobs: { enqueue: unavailable },
          now: () => new Date(),
        };
      },
      systemDeps() {
        throw new Error("no system dependencies in this runtime");
      },
      jobContext() {
        throw new Error("no job context in this runtime");
      },
      linkSecret: null,
      limits: world.limits,
    };
  });

  return { usersBySub, toolCalls, captured, limited };
}

export async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return { verifier, challenge };
}

export async function registerClient(name = "Claude"): Promise<string> {
  const response = await send("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [CLIENT_REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  if (response.status !== 201)
    throw new Error(`registration failed: ${response.status} ${await response.text()}`);
  return ((await response.json()) as { client_id: string }).client_id;
}

export function authorizePath(
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
): string {
  return `/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLIENT_REDIRECT,
    scope: "adjacent offline_access",
    state: "client-state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
    ...extra,
  })}`;
}

export const handleFrom = (html: string): string =>
  /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? "";

export type Tokens = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
};

export async function tokenRequest(form: Record<string, string>): Promise<Response> {
  return send("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });
}

/** Drives the whole browser flow for one person and returns their tokens. */
export async function signIn(
  google: FakeGoogle,
  person: { sub: string; email: string; name?: string; given_name?: string },
): Promise<{ tokens: Tokens; clientId: string; browser: Browser }> {
  const clientId = await registerClient();
  const { verifier, challenge } = await pkce();
  const browser = new Browser();

  const consent = await browser.go(authorizePath(clientId, challenge));
  const toGoogle = await browser.post("/authorize", {
    handle: handleFrom(await consent.text()),
    decision: "approve",
  });
  const googleUrl = new URL(toGoogle.headers.get("location") ?? "");

  google.willSignIn(person, { nonce: googleUrl.searchParams.get("nonce") });
  const back = await browser.go(
    `/callback?code=google-code&state=${googleUrl.searchParams.get("state")}`,
  );
  const code = new URL(back.headers.get("location") ?? "").searchParams.get("code") ?? "";

  const response = await tokenRequest({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: clientId,
    redirect_uri: CLIENT_REDIRECT,
    resource: RESOURCE,
  });
  if (!response.ok)
    throw new Error(`token exchange failed: ${response.status} ${await response.text()}`);
  return { tokens: (await response.json()) as Tokens, clientId, browser };
}
