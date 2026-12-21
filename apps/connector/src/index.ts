import { env as workerEnv } from "cloudflare:workers";
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { handleAuth } from "./auth/handler";
import { createServer, SERVER_NAME, SERVER_VERSION } from "./mcp/server";
import { getRuntime } from "./runtime";

const MCP_ROUTE = "/mcp";
const SCOPE = "adjacent";

const resource = new URL(workerEnv.MCP_RESOURCE);

/**
 * The MCP endpoint. OAuthProvider has already verified the bearer token and
 * that it was issued for this resource before a request gets here.
 */
const mcp: ExportedHandler<Env> = {
  fetch(request, env, ctx) {
    const runtime = getRuntime(env);
    // A handler per request so the server factory can close over this
    // request's dependencies. Construction is cheap; the server itself was
    // already per-request.
    const handler = createMcpHandler(
      () =>
        createServer({
          userId: () => {
            const userId = getMcpAuthContext()?.props.userId;
            if (typeof userId !== "string")
              throw new Error("request reached a tool without a user");
            return userId;
          },
          get deps() {
            return runtime.toolDeps(this.userId());
          },
        }),
      {
        route: MCP_ROUTE,
        // Host and Origin are checked on every request (DNS-rebinding defence).
        // localhost and workers.dev are allowed by default; a custom domain
        // must be listed, so it is derived from the resource URL.
        allowedHostnames: [resource.hostname],
      },
    );
    return handler(request, env, ctx);
  },
};

/** Everything that is not the MCP endpoint or an endpoint the OAuth library owns. */
const site: ExportedHandler<Env> = {
  async fetch(request, env) {
    const auth = await handleAuth(request, env, getRuntime(env));
    if (auth) return auth;

    const { pathname } = new URL(request.url);
    if (pathname === "/healthz" && request.method === "GET") {
      return Response.json({
        ok: true,
        name: SERVER_NAME,
        version: SERVER_VERSION,
        environment: env.ENVIRONMENT,
      });
    }
    return new Response("Not found", { status: 404 });
  },
};

export default new OAuthProvider<Env>({
  apiRoute: MCP_ROUTE,
  apiHandler: mcp as Required<Pick<ExportedHandler<Env>, "fetch">>,
  defaultHandler: site as Required<Pick<ExportedHandler<Env>, "fetch">>,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  // Open registration is required: any MCP client may connect. The consent
  // page is what protects users from a client that registers a misleading name.
  clientRegistrationEndpoint: "/oauth/register",
  // Lets a client identify itself with an HTTPS URL it controls instead of
  // registering. Needs the global_fetch_strictly_public compatibility flag.
  clientIdMetadataDocumentEnabled: true,
  // One scope: every user both reads and writes, and step-up authorization is
  // unevenly supported across MCP clients (DESIGN.md section 6.1).
  scopesSupported: [SCOPE, "offline_access"],
  requiredScopes: [SCOPE],
  resourceMetadata: {
    resource: resource.toString(),
    authorization_servers: [resource.origin],
  },
  accessTokenTTL: 60 * 60,
  refreshTokenTTL: 30 * 24 * 60 * 60,
  // Sliding expiry: someone who keeps using the connector stays connected.
  refreshTokenIdleTTL: 30 * 24 * 60 * 60,
});
