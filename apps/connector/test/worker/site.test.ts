import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const page = (path: string) => env.ASSETS.fetch(new Request(`http://localhost:8787${path}`));

describe("static site", () => {
  it.each([
    ["/", "Someone else is working on your problem"],
    ["/docs", "Connect Adjacent"],
    ["/privacy", "Privacy policy"],
    ["/terms", "Terms of use"],
  ])("serves %s", async (path, heading) => {
    const response = await page(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toContain(heading);
  });

  it("serves the icon and robots file, and nothing for unknown paths", async () => {
    expect((await page("/icon.svg")).headers.get("content-type")).toContain("image/svg+xml");
    expect(await (await page("/robots.txt")).text()).toContain("Disallow: /admin");
    expect((await page("/no-such-page")).status).toBe(404);
  });

  it("has no scripts, forms or third-party requests in any page", async () => {
    for (const path of ["/", "/docs", "/privacy", "/terms"]) {
      // The connector address in the docs is a placeholder until a domain is chosen.
      const html = (await (await page(path)).text()).replace('https://<span class="todo">[[', "");
      expect(html, path).not.toMatch(/<script|<form|<iframe|https?:\/\//i);
    }
  });

  it("the privacy policy names every company that processes user data", async () => {
    const html = await (await page("/privacy")).text();
    // No model provider is a processor: the server calls none.
    expect(html).toContain("No AI model on our side reads your card");
    for (const processor of ["Cloudflare", "Neon", "Google", "Resend"]) {
      expect(html, processor).toContain(processor);
    }
  });
});
