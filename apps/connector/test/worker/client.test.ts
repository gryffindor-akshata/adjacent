import { exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { SERVER_INSTRUCTIONS, SERVER_NAME } from "../../src/mcp/server";

/** Routes the official client's HTTP calls straight into the Worker's fetch handler. */
const workerFetch: typeof fetch = (input, init) => {
  const request = new Request(input, init);
  const headers = new Headers(request.headers);
  headers.set("host", "localhost:8787");
  return exports.default.fetch(new Request(request, { headers }));
};

async function connect(mode: "legacy" | "auto"): Promise<Client> {
  const client = new Client(
    { name: "test-client", version: "0.0.0" },
    { versionNegotiation: { mode } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://localhost:8787/mcp"), { fetch: workerFetch }),
  );
  return client;
}

// The same endpoint serves both protocol generations: 2025-era clients that
// open with `initialize`, and stateless clients that probe `server/discover`.
describe.each([
  ["legacy", "2025-11-25"],
  ["auto", "2026-07-28"],
] as const)("official MCP client over Streamable HTTP (%s negotiation)", (mode, revision) => {
  it(`negotiates ${revision}, reads the instructions and lists tools`, async () => {
    const client = await connect(mode);
    expect(client.getNegotiatedProtocolVersion()).toBe(revision);
    expect(client.getServerVersion()?.name).toBe(SERVER_NAME);
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    // No tools until sign-in exists (milestone 3): every tool acts for a user.
    expect(await client.listTools()).toEqual({ tools: [] });
  });
});
