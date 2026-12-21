import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { SERVER_INSTRUCTIONS, SERVER_NAME } from "../../src/mcp/server";

const BASE = "http://localhost:8787";
// Synthetic requests carry no Host header; the MCP handler requires one.
const HOST = { host: "localhost:8787" };

async function rpc(method: string, params: unknown, id = 1): Promise<Response> {
  return exports.default.fetch(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        ...HOST,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
  );
}

async function readResult(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  // Streamable HTTP may answer as JSON or as a single SSE event.
  const json = text.startsWith("{")
    ? text
    : (text
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5) ?? "{}");
  return JSON.parse(json) as Record<string, unknown>;
}

describe("worker", () => {
  it("answers the health check", async () => {
    const response = await exports.default.fetch(new Request(`${BASE}/healthz`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, name: SERVER_NAME });
  });

  it("returns 404 for unknown paths", async () => {
    const response = await exports.default.fetch(new Request(`${BASE}/nope`));
    expect(response.status).toBe(404);
  });

  it("rejects a browser request from an unknown origin", async () => {
    const response = await exports.default.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          ...HOST,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          origin: "https://evil.example",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.text()).toMatch(/origin/i);
  });

  it("rejects a request with an unexpected Host", async () => {
    const response = await exports.default.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          host: "attacker.example",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(response.status).toBe(403);
  });
});

describe("mcp endpoint (2025-era client)", () => {
  it("completes initialize and returns server info and instructions", async () => {
    const response = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "0.0.0" },
    });
    expect(response.status).toBe(200);
    const body = await readResult(response);
    expect(body.result).toMatchObject({
      serverInfo: { name: SERVER_NAME },
      instructions: SERVER_INSTRUCTIONS,
    });
  });
});

describe("server instructions", () => {
  it("puts the safety rules inside the first 512 characters", () => {
    const head = SERVER_INSTRUCTIONS.slice(0, 512);
    expect(head).toContain("save_card");
    expect(head).toContain("request_intro");
    expect(head).toContain("untrusted");
  });
});
