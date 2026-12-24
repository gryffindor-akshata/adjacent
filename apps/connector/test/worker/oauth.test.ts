import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SERVER_INSTRUCTIONS } from "../../src/mcp/server";
import { setRuntimeForTests } from "../../src/runtime";
import {
  authorizePath,
  Browser,
  CLIENT_REDIRECT,
  createFakeGoogle,
  type FakeGoogle,
  GOOGLE_CLIENT_ID,
  handleFrom,
  installRuntime,
  pkce,
  RESOURCE,
  registerClient,
  send,
  signIn,
  type Tokens,
  tokenRequest,
} from "./harness";

let google: FakeGoogle;
let world: ReturnType<typeof installRuntime>;

beforeAll(async () => {
  google = await createFakeGoogle();
  world = installRuntime(google);
});
afterAll(() => setRuntimeForTests(null));

const ASHA = {
  sub: "google-asha",
  email: "asha@example.test",
  name: "Asha Rao",
  given_name: "Asha",
};

/** Walks a browser to the point where Google would redirect back. */
async function untilGoogle(clientName = "Claude") {
  const clientId = await registerClient(clientName);
  const { verifier, challenge } = await pkce();
  const browser = new Browser();
  const consent = await browser.go(authorizePath(clientId, challenge));
  const html = await consent.text();
  const toGoogle = await browser.post("/authorize", {
    handle: handleFrom(html),
    decision: "approve",
  });
  const googleUrl = new URL(toGoogle.headers.get("location") ?? "");
  const state = googleUrl.searchParams.get("state") ?? "";
  const nonce = googleUrl.searchParams.get("nonce") ?? "";
  return {
    clientId,
    verifier,
    challenge,
    browser,
    consent,
    html,
    toGoogle,
    googleUrl,
    state,
    nonce,
  };
}

async function mcpClient(accessToken: string, mode: "legacy" | "auto" = "auto"): Promise<Client> {
  const client = new Client(
    { name: "test-client", version: "0.0.0" },
    { versionNegotiation: { mode } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(RESOURCE), {
      fetch: (input, init) => {
        const request = new Request(input, init);
        const headers = new Headers(request.headers);
        headers.set("authorization", `Bearer ${accessToken}`);
        return send(new URL(request.url).pathname, {
          method: request.method,
          headers,
          body: request.body,
          // Required by the runtime when forwarding a streamed request body.
          ...({ duplex: "half" } as RequestInit),
        });
      },
    }),
  );
  return client;
}

describe("discovery", () => {
  it("publishes protected-resource metadata that points at this authorization server", async () => {
    const response = await send("/.well-known/oauth-protected-resource/mcp");
    expect(await response.json()).toMatchObject({
      resource: RESOURCE,
      authorization_servers: ["http://localhost:8787"],
      scopes_supported: ["adjacent"],
    });
  });

  it("publishes authorization-server metadata with PKCE, registration and client metadata documents", async () => {
    const metadata = (await (
      await send("/.well-known/oauth-authorization-server")
    ).json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuer: "http://localhost:8787",
      authorization_endpoint: "http://localhost:8787/authorize",
      token_endpoint: "http://localhost:8787/oauth/token",
      registration_endpoint: "http://localhost:8787/oauth/register",
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
    });
    expect(metadata.scopes_supported).toEqual(["adjacent", "offline_access"]);
  });
});

describe("consent page", () => {
  it("names the client, where access goes, and that the name is unverified, with client text escaped", async () => {
    const { consent, html } = await untilGoogle('Claude <script>alert("x")</script>');
    expect(consent.status).toBe(200);
    expect(html).not.toContain("<script>");
    expect(html).toContain("Claude &#60;script&#62;");
    expect(html).toContain("<strong>claude.ai</strong>");
    expect(html).toContain("not verified");
    expect(html).toContain("Continue with Google");
  });

  it("cannot be framed or cached, and binds the form to the browser with a host-only cookie", async () => {
    const { consent } = await untilGoogle();
    expect(consent.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(consent.headers.get("cache-control")).toBe("no-store");
    const [cookie = ""] = consent.headers.getSetCookie();
    expect(cookie).toMatch(/^__Host-oauth-consent-/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
  });

  it("rejects a request for an unregistered client or redirect without redirecting anywhere", async () => {
    const { challenge } = await pkce();
    const unknown = await send(authorizePath("no-such-client", challenge));
    expect(unknown.status).toBe(400);
    expect(unknown.headers.get("location")).toBeNull();

    const clientId = await registerClient();
    const wrongRedirect = await send(
      authorizePath(clientId, challenge, { redirect_uri: "https://evil.example/cb" }),
    );
    expect(wrongRedirect.status).toBe(400);
    expect(wrongRedirect.headers.get("location")).toBeNull();
  });

  it("refuses a forged approval posted without the browser's binding cookie", async () => {
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const victim = new Browser();
    const handle = handleFrom(await (await victim.go(authorizePath(clientId, challenge))).text());

    const forged = await new Browser().post("/authorize", { handle, decision: "approve" });
    expect(forged.status).toBe(400);
    expect(forged.headers.get("location")).toBeNull();
  });

  it("sends the client an access_denied error when the user cancels", async () => {
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const browser = new Browser();
    const handle = handleFrom(await (await browser.go(authorizePath(clientId, challenge))).text());
    const denied = await browser.post("/authorize", { handle, decision: "deny" });
    const location = new URL(denied.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(CLIENT_REDIRECT);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("client-state-123");
  });

  it("skips the page for a client this browser already approved, but not for a new client", async () => {
    const first = await untilGoogle();
    const { challenge } = await pkce();

    const again = await first.browser.go(authorizePath(first.clientId, challenge));
    expect(again.status).toBe(302);
    expect(again.headers.get("location")).toContain("https://accounts.google.com/");

    const otherClient = await registerClient("Some other app");
    const other = await first.browser.go(authorizePath(otherClient, challenge));
    expect(other.status).toBe(200);
    expect(await other.text()).toContain("Some other app");
  });
});

describe("Google sign-in", () => {
  it("sends the browser to Google with PKCE, a nonce and the callback URL", async () => {
    const { googleUrl, state, nonce } = await untilGoogle();
    expect(`${googleUrl.origin}${googleUrl.pathname}`).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(Object.fromEntries(googleUrl.searchParams)).toMatchObject({
      client_id: GOOGLE_CLIENT_ID,
      redirect_uri: "http://localhost:8787/callback",
      scope: "openid email profile",
      code_challenge_method: "S256",
      response_type: "code",
    });
    expect(state.length).toBeGreaterThan(20);
    expect(nonce.length).toBeGreaterThan(20);
  });

  it("completes: exchanges the code with the verifier, creates the user and returns to the client", async () => {
    const flow = await untilGoogle();
    google.willSignIn(ASHA, { nonce: flow.nonce });
    google.state.tokenCalls.length = 0;

    const back = await flow.browser.go(`/callback?code=google-code&state=${flow.state}`);
    expect(back.status).toBe(302);
    const location = new URL(back.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(CLIENT_REDIRECT);
    expect(location.searchParams.get("state")).toBe("client-state-123");
    expect(location.searchParams.get("iss")).toBe("http://localhost:8787");
    expect(location.searchParams.get("code")).toBeTruthy();

    const sent = google.state.tokenCalls[0];
    expect(sent?.get("code")).toBe("google-code");
    expect(sent?.get("code_verifier")?.length).toBeGreaterThan(40);
    expect(sent?.get("redirect_uri")).toBe("http://localhost:8787/callback");
    expect(world.usersBySub.get(ASHA.sub)?.identity).toMatchObject({
      email: ASHA.email,
      givenName: "Asha",
    });
  });

  it("refuses a callback replayed in the same browser or opened in another one", async () => {
    const flow = await untilGoogle();
    google.willSignIn(ASHA, { nonce: flow.nonce });
    const path = `/callback?code=google-code&state=${flow.state}`;

    const stolen = await new Browser().go(path);
    expect(stolen.status).toBe(400);

    expect((await flow.browser.go(path)).status).toBe(302);
    const replay = await flow.browser.go(path);
    expect(replay.status).toBe(400);
    expect(replay.headers.get("location")).toBeNull();
  });

  it("tells the client access was denied when the user cancels at Google", async () => {
    const flow = await untilGoogle();
    const back = await flow.browser.go(`/callback?error=access_denied&state=${flow.state}`);
    const location = new URL(back.headers.get("location") ?? "");
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("code")).toBeNull();
  });

  it.each([
    ["an unverified email", { email_verified: false }, /not verified/],
    ["a token for another app", { aud: "someone-elses-client-id" }, /could not be verified/],
    [
      "a token from another issuer",
      { iss: "https://accounts.evil.example" },
      /could not be verified/,
    ],
    ["an expired token", { exp: 1_000 }, /could not be verified/],
    ["a mismatched nonce", { nonce: "not-the-nonce-we-sent" }, /could not be verified/],
  ])("rejects %s and issues no code", async (_label, overrides, message) => {
    const flow = await untilGoogle();
    const before = world.usersBySub.size;
    google.willSignIn(
      { ...ASHA, sub: `google-bad-${_label}` },
      { nonce: flow.nonce, ...overrides },
    );
    const back = await flow.browser.go(`/callback?code=google-code&state=${flow.state}`);
    expect(back.status).toBe(400);
    expect(back.headers.get("location")).toBeNull();
    expect(await back.text()).toMatch(message);
    expect(world.usersBySub.size).toBe(before);
  });

  it("rejects an ID token whose payload was altered after signing", async () => {
    const flow = await untilGoogle();
    google.willSignIn(ASHA, { nonce: flow.nonce });
    google.state.tamper = true;
    const back = await flow.browser.go(`/callback?code=google-code&state=${flow.state}`);
    expect(back.status).toBe(400);
    expect(await back.text()).toMatch(/could not be verified/);
  });
});

describe("tokens", () => {
  it("requires the PKCE verifier and uses each authorization code once", async () => {
    const flow = await untilGoogle();
    google.willSignIn(ASHA, { nonce: flow.nonce });
    const back = await flow.browser.go(`/callback?code=google-code&state=${flow.state}`);
    const code = new URL(back.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const base = {
      grant_type: "authorization_code",
      code,
      client_id: flow.clientId,
      redirect_uri: CLIENT_REDIRECT,
    };

    expect((await tokenRequest({ ...base, code_verifier: "x".repeat(43) })).status).toBe(400);
    expect((await tokenRequest(base)).status).toBe(400);
    expect((await tokenRequest({ ...base, code_verifier: flow.verifier })).status).toBe(200);
    // Once redeemed, the code is spent.
    expect((await tokenRequest({ ...base, code_verifier: flow.verifier })).status).toBe(400);
  });

  it("issues an access token for this resource and rotates refresh tokens", async () => {
    const { tokens, clientId } = await signIn(google, ASHA);
    expect(tokens).toMatchObject({ token_type: "bearer", expires_in: 3600 });

    const refreshed = await tokenRequest({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as Tokens;
    expect(next.access_token).not.toBe(tokens.access_token);
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
  });

  it("will not mint a token for a different resource", async () => {
    const flow = await untilGoogle();
    google.willSignIn(ASHA, { nonce: flow.nonce });
    const back = await flow.browser.go(`/callback?code=google-code&state=${flow.state}`);
    const code = new URL(back.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const response = await tokenRequest({
      grant_type: "authorization_code",
      code,
      code_verifier: flow.verifier,
      client_id: flow.clientId,
      redirect_uri: CLIENT_REDIRECT,
      resource: "https://another-service.example/mcp",
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe("invalid_target");
  });
});

describe.each([
  ["legacy", "2025-11-25"],
  ["auto", "2026-07-28"],
] as const)("authenticated MCP session (%s negotiation)", (mode, revision) => {
  it(`negotiates ${revision}, lists all tools and runs them as the signed-in user`, async () => {
    const { tokens } = await signIn(google, ASHA);
    const userId = world.usersBySub.get(ASHA.sub)?.id;
    const client = await mcpClient(tokens.access_token, mode);

    expect(client.getNegotiatedProtocolVersion()).toBe(revision);
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(9);

    world.toolCalls.length = 0;
    const result = await client.callTool({ name: "get_my_card", arguments: {} });
    // The tool ran for the right user. It fails only because this runtime has no database.
    expect(world.toolCalls).toEqual([userId]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("temporarily_unavailable");
    expect(JSON.stringify(result)).not.toContain("no database");
  });
});

describe("sessions", () => {
  it("keeps two people apart: each token reaches tools as its own user", async () => {
    const asha = await signIn(google, ASHA);
    const ben = await signIn(google, {
      sub: "google-ben",
      email: "ben@example.test",
      given_name: "Ben",
    });
    const ashaId = world.usersBySub.get(ASHA.sub)?.id;
    const benId = world.usersBySub.get("google-ben")?.id;
    expect(ashaId).not.toBe(benId);

    world.toolCalls.length = 0;
    await (await mcpClient(ben.tokens.access_token)).callTool({
      name: "get_my_card",
      arguments: {},
    });
    await (await mcpClient(asha.tokens.access_token)).callTool({
      name: "get_my_card",
      arguments: {},
    });
    expect(world.toolCalls).toEqual([benId, ashaId]);
  });

  it("recognises a returning Google account as the same user", async () => {
    await signIn(google, ASHA);
    const before = world.usersBySub.get(ASHA.sub)?.id;
    await signIn(google, { ...ASHA, email: "asha.new@example.test" });
    expect(world.usersBySub.get(ASHA.sub)?.id).toBe(before);
    expect(world.usersBySub.get(ASHA.sub)?.identity.email).toBe("asha.new@example.test");
  });

  it("revoking a user's sessions invalidates their access and refresh tokens", async () => {
    const { tokens, clientId } = await signIn(google, {
      sub: "google-cara",
      email: "cara@example.test",
    });
    const userId = world.usersBySub.get("google-cara")?.id ?? "";
    const call = () =>
      send("/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
    expect((await call()).status).not.toBe(401);

    // This is what delete_my_data runs before deleting anything.
    await world.captured.sessions?.revokeAll(userId);

    expect((await call()).status).toBe(401);
    const refresh = await tokenRequest({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(refresh.status).toBe(400);
  });
});

describe("rate limits", () => {
  const ping = (token: string) =>
    send("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });

  it("slows one signed-in user down without affecting another", async () => {
    const dana = await signIn(google, { sub: "google-dana", email: "dana@example.test" });
    const eli = await signIn(google, { sub: "google-eli", email: "eli@example.test" });
    world.limited.users.add(world.usersBySub.get("google-dana")?.id ?? "");

    const limited = await ping(dana.tokens.access_token);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect((await ping(eli.tokens.access_token)).status).not.toBe(429);
    world.limited.users.clear();
    expect((await ping(dana.tokens.access_token)).status).not.toBe(429);
  });

  it("limits the public sign-in and link pages by address, and nothing else", async () => {
    world.limited.addresses.add("203.0.113.9");
    const from = { headers: { "cf-connecting-ip": "203.0.113.9" } };
    for (const path of [
      "/authorize?client_id=x",
      "/oauth/token",
      "/callback?state=x",
      "/i/token",
      "/admin",
    ]) {
      expect((await send(path, from)).status, path).toBe(429);
    }
    expect((await send("/healthz", from)).status).toBe(200);
    expect(
      (await send("/authorize?client_id=x", { headers: { "cf-connecting-ip": "203.0.113.10" } }))
        .status,
    ).not.toBe(429);
    world.limited.addresses.clear();
  });
});

describe("admin pages", () => {
  it("do not exist until access is configured", async () => {
    expect((await send("/admin")).status).toBe(404);
    expect((await send("/admin/match", { method: "POST" })).status).toBe(404);
  });
});
