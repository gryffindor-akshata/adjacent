import { env as workerEnv } from "cloudflare:workers";
import {
  getOAuthApi,
  OAuthProvider,
  type OAuthProviderOptions,
} from "@cloudflare/workers-oauth-provider";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { accessConfig, adminFromRequest } from "./admin/access";
import { handleAdmin } from "./admin/pages";
import { handleAuth } from "./auth/handler";
import { expireStale, purge, sendDigests, sendFeedbackRequests } from "./core/background";
import { handleJob, retryDelay } from "./jobs/handle";
import { handleLinks } from "./links/pages";
import { createServer, SERVER_NAME, SERVER_VERSION } from "./mcp/server";
import type { Job } from "./ports";
import { getRuntime, registerOAuthApi } from "./runtime";

const MCP_ROUTE = "/mcp";
const SCOPE = "adjacent";

const resource = new URL(workerEnv.MCP_RESOURCE);

/**
 * The MCP endpoint. OAuthProvider has already verified the bearer token and
 * that it was issued for this resource before a request gets here.
 */
const mcp: ExportedHandler<Env> = {
  async fetch(request, env, ctx) {
    const runtime = getRuntime(env);
    // OAuthProvider puts the token's props on the context before calling us.
    const caller = (ctx as ExecutionContext & { props?: { userId?: unknown } }).props?.userId;
    if (typeof caller === "string" && !(await runtime.limits.user(caller)))
      return tooManyRequests();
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
    const runtime = getRuntime(env);
    const { pathname } = new URL(request.url);
    const auth = await handleAuth(request, env, runtime);
    if (auth) return auth;

    if (runtime.linkSecret) {
      const linked = await handleLinks(request, {
        deps: runtime.systemDeps(),
        secret: runtime.linkSecret,
      });
      if (linked) return linked;
    }

    // Admin pages exist only when Access is configured, and only for a
    // verified assertion naming an allowed address. Everyone else gets the
    // same 404 as any unknown path.
    const access = accessConfig(env);
    if (access && runtime.linkSecret && (pathname === "/admin" || pathname.startsWith("/admin/"))) {
      const admin = await adminFromRequest(request, access, runtime.fetch, runtime.now());
      if (admin) {
        const page = await handleAdmin(request, {
          deps: runtime.systemDeps(),
          admin,
          secret: runtime.linkSecret,
        });
        if (page) return page;
      }
    }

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

const oauthOptions: OAuthProviderOptions<Env> = {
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
};

const provider = new OAuthProvider<Env>(oauthOptions);
registerOAuthApi((env) => getOAuthApi(oauthOptions, env));

/** Cron expressions from wrangler.jsonc. Times are UTC. */
export const CRON = { hourly: "0 * * * *", daily: "15 3 * * *", weekly: "30 4 * * 1" } as const;

/** Paths a stranger can hit without a token: sign-in, token exchange, email links, admin. */
const IP_LIMITED = /^\/(authorize|callback|oauth\/|i\/|f\/|u\/|admin)/;

function tooManyRequests(): Response {
  return new Response("Too many requests. Try again in a minute.", {
    status: 429,
    headers: { "retry-after": "60", "cache-control": "no-store" },
  });
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (IP_LIMITED.test(pathname)) {
      // Set by Cloudflare's edge; cannot be spoofed by the client.
      const address = request.headers.get("cf-connecting-ip") ?? "unknown";
      if (!(await getRuntime(env).limits.ip(address))) return tooManyRequests();
    }
    try {
      return await provider.fetch(request, env, ctx);
    } catch (error) {
      // Last resort. No request details beyond the path; no user text.
      console.error(
        JSON.stringify({
          level: "error",
          message: "unhandled",
          path: pathname,
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
      return new Response("Something went wrong.", {
        status: 500,
        headers: { "cache-control": "no-store" },
      });
    }
  },

  /** Background jobs: email delivery, finishing pending cards, new-match alerts. */
  async queue(batch, env) {
    const context = getRuntime(env).jobContext();
    for (const message of batch.messages) {
      try {
        await handleJob(message.body, context);
        message.ack();
      } catch (error) {
        console.error(
          JSON.stringify({
            level: "error",
            message: "job failed",
            type: message.body.type,
            attempt: message.attempts,
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
        // After max_retries the queue moves the message to the dead-letter queue.
        message.retry({ delaySeconds: retryDelay(message.attempts) });
      }
    }
  },

  async scheduled(controller, env) {
    const deps = getRuntime(env).systemDeps();
    switch (controller.cron) {
      case CRON.hourly:
        await expireStale(deps);
        break;
      case CRON.daily:
        await sendFeedbackRequests(deps);
        await purge(deps);
        // Expired OAuth codes, tokens and consent records.
        await provider.purgeExpiredData(env);
        break;
      case CRON.weekly:
        await sendDigests(deps);
        break;
      default:
        console.error(
          JSON.stringify({ level: "error", message: "unknown cron", cron: controller.cron }),
        );
    }
  },
} satisfies ExportedHandler<Env, Job>;
