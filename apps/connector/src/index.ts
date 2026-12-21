import { env as workerEnv } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer, SERVER_NAME, SERVER_VERSION } from "./mcp/server";

const MCP_ROUTE = "/mcp";

// The handler checks Host and Origin on every request (DNS-rebinding defence).
// localhost and workers.dev are allowed by default; a custom domain must be
// listed, so we derive it from the resource URL that clients connect to.
const resourceHostname = new URL(workerEnv.MCP_RESOURCE).hostname;

// Created once at module scope; called per request.
const mcpHandler = createMcpHandler(() => createServer(), {
  route: MCP_ROUTE,
  allowedHostnames: [resourceHostname],
});

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === MCP_ROUTE) {
      return mcpHandler(request, env, ctx);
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
} satisfies ExportedHandler<Env>;
