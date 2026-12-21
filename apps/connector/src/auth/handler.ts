import {
  AuthorizationError,
  type AuthRequest,
  authorizationErrorRedirect,
  CimdFetchError,
} from "@cloudflare/workers-oauth-provider";
import type { Runtime } from "../runtime";
import {
  exchangeCode,
  googleAuthorizeUrl,
  randomToken,
  SignInError,
  verifyIdToken,
} from "./google";
import { consentPage, messagePage } from "./pages";

const CALLBACK_PATH = "/callback";

/** What we stash across the Google round trip. Kept server-side, encrypted, by the OAuth library. */
type Upstream = { verifier: string; nonce: string };

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://accounts.google.com; frame-ancestors 'none'; base-uri 'none'",
};

function html(body: string, status: number, extra?: Headers): Response {
  const headers = new Headers(extra);
  for (const [name, value] of Object.entries(HTML_HEADERS)) headers.set(name, value);
  return new Response(body, { status, headers });
}

function redirect(location: string, extra?: Headers): Response {
  const headers = new Headers(extra);
  headers.set("location", location);
  headers.set("cache-control", "no-store");
  return new Response(null, { status: 302, headers });
}

/**
 * The authorization endpoint and the Google callback.
 *
 *   GET  /authorize  validate the client's request, show the consent page
 *   POST /authorize  on approval, send the browser to Google
 *   GET  /callback   verify Google's answer, create or update the user, issue the code
 *
 * Returns null for any other path so the caller can serve it.
 */
export async function handleAuth(
  request: Request,
  env: Env,
  runtime: Runtime,
): Promise<Response | null> {
  const url = new URL(request.url);
  try {
    if (url.pathname === "/authorize" && request.method === "GET")
      return await showConsent(request, env, runtime);
    if (url.pathname === "/authorize" && request.method === "POST")
      return await decideConsent(request, env, runtime);
    if (url.pathname === CALLBACK_PATH && request.method === "GET")
      return await finishSignIn(request, env, runtime);
    return null;
  } catch (error) {
    // Redirecting back to the client is only safe once the library has
    // validated the client and its exact redirect URI; it says so by
    // providing redirectTo. Everything else is rendered here.
    if (error instanceof AuthorizationError && error.redirectTo) return redirect(error.redirectTo);
    if (error instanceof AuthorizationError) {
      return html(
        messagePage(
          "This sign-in link is no longer valid",
          "It may have expired or already been used. Go back to your assistant and connect again.",
        ),
        400,
      );
    }
    if (error instanceof CimdFetchError) {
      return html(
        messagePage(
          "This app could not be verified",
          "Adjacent could not confirm which app is asking to connect. Try again from your assistant.",
        ),
        400,
      );
    }
    if (error instanceof SignInError)
      return html(messagePage("Sign-in did not complete", error.message), 400);
    throw error;
  }
}

function rememberOptions(env: Env) {
  // No `subject`: we only learn who the user is after Google, so an approval
  // belongs to the browser. It is still bound to the client, its redirect URI
  // and the resource, so a different client always gets the page.
  return { secret: env.CONSENT_SECRET };
}

async function showConsent(request: Request, env: Env, runtime: Runtime): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const authRequest = await oauth.parseAuthRequest(request);
  if (await oauth.isConsentRemembered(request, authRequest, rememberOptions(env))) {
    return startGoogle(request, env, runtime, authRequest, new Headers());
  }
  // describeConsent first: a failed client lookup then leaves nothing behind in KV.
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  return html(consentPage(details, consent.handle), 200, consent.headers);
}

async function decideConsent(request: Request, env: Env, runtime: Runtime): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return redirect(denied.redirectTo, denied.headers);
  }
  // The request comes back from storage, never from the form, so the page
  // cannot be made to approve a different client or redirect URI.
  const approved = await oauth.approveConsent(request, handle, { remember: rememberOptions(env) });
  return startGoogle(request, env, runtime, approved.request, approved.headers);
}

async function startGoogle(
  request: Request,
  env: Env,
  _runtime: Runtime,
  authRequest: AuthRequest,
  headers: Headers,
): Promise<Response> {
  const data: Upstream = { verifier: randomToken(48), nonce: randomToken(24) };
  // Only now does a `state` exist. It is single-use and bound to this browser
  // by a cookie, so a stolen Google code cannot be replayed elsewhere.
  const upstream = await env.OAUTH_PROVIDER.beginUpstream(authRequest, { data, headers });
  const location = await googleAuthorizeUrl({
    clientId: env.GOOGLE_CLIENT_ID,
    redirectUri: new URL(CALLBACK_PATH, request.url).toString(),
    state: upstream.state,
    nonce: data.nonce,
    verifier: data.verifier,
  });
  return redirect(location, upstream.headers);
}

async function finishSignIn(request: Request, env: Env, runtime: Runtime): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const url = new URL(request.url);
  const { request: original, data, headers } = await oauth.finishUpstream<Upstream>(request);

  const code = url.searchParams.get("code");
  if (url.searchParams.get("error") || !code) {
    // The person cancelled at Google, or Google refused. Tell the client.
    return redirect(authorizationErrorRedirect(original, "access_denied"), headers);
  }

  const idToken = await exchangeCode(runtime.fetch, {
    code,
    verifier: data.verifier,
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    redirectUri: new URL(CALLBACK_PATH, request.url).toString(),
  });
  const identity = await verifyIdToken(runtime.fetch, idToken, {
    clientId: env.GOOGLE_CLIENT_ID,
    nonce: data.nonce,
    now: runtime.now(),
  });
  const user = await runtime.users.upsertFromGoogle(identity);

  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: user.id,
    metadata: {},
    scope: original.scope,
    // The only thing tools ever learn from the token. Google's tokens are not kept.
    props: { userId: user.id },
  });
  return redirect(redirectTo, headers);
}
