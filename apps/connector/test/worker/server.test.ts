import { describe, expect, it } from "vitest";
import { SERVER_INSTRUCTIONS, SERVER_NAME } from "../../src/mcp/server";
import { send } from "./harness";

describe("worker", () => {
  it("answers the health check", async () => {
    const response = await send("/healthz");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, name: SERVER_NAME });
  });

  it("returns 404 for unknown paths", async () => {
    expect((await send("/nope")).status).toBe(404);
  });

  it("refuses the MCP endpoint without a token and says where to get one", async () => {
    const response = await send("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain(
      'resource_metadata="http://localhost:8787/.well-known/oauth-protected-resource/mcp"',
    );
    expect(challenge).toContain('scope="adjacent"');
  });

  it("refuses a made-up token", async () => {
    const response = await send("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer user-1:grant:not-a-real-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(401);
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
