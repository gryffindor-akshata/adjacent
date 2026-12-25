import { cards, reports, rerankCache, users } from "@adjacent/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accessConfig, adminFromRequest } from "../../src/admin/access";
import { csrfToken, handleAdmin } from "../../src/admin/pages";
import { resetJwksCache } from "../../src/auth/jwt";
import { CARDS, createWorld, type TestUser } from "./harness";

const world = await createWorld();
afterAll(() => world.close());
beforeEach(() => world.reset());

const SECRET = "test-link-secret-0123456789abcdef0123456789";
const ADMIN = "founder@example.test";
const TEAM = "adjacent.cloudflareaccess.com";
const AUD = "access-app-audience-tag";
const config = { teamDomain: TEAM, audience: AUD, admins: [ADMIN] };

const b64url = (input: ArrayBuffer | string) =>
  Buffer.from(
    typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input),
  ).toString("base64url");

let keys: CryptoKeyPair;
let jwks: typeof fetch;
beforeAll(async () => {
  keys = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
  jwks = async (input) => {
    expect(String(input)).toBe(`https://${TEAM}/cdn-cgi/access/certs`);
    return Response.json({ keys: [{ ...jwk, kid: "access-key", alg: "RS256" }] });
  };
});

async function assertion(claims: Record<string, unknown> = {}): Promise<string> {
  const header = b64url(JSON.stringify({ alg: "RS256", kid: "access-key" }));
  const now = Math.floor(world.deps.now().getTime() / 1000);
  const payload = b64url(
    JSON.stringify({
      iss: `https://${TEAM}`,
      aud: [AUD],
      email: ADMIN,
      iat: now,
      exp: now + 300,
      ...claims,
    }),
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    keys.privateKey,
    new TextEncoder().encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${b64url(signature)}`;
}

const who = async (token: string | null) => {
  resetJwksCache();
  const headers = token ? { "cf-access-jwt-assertion": token } : undefined;
  return adminFromRequest(
    new Request("https://adjacent.test/admin", { headers }),
    config,
    jwks,
    world.deps.now(),
  );
};

describe("admin access", () => {
  it("is off unless the team, audience and an allowed address are all configured", () => {
    expect(accessConfig({})).toBeNull();
    expect(accessConfig({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD })).toBeNull();
    expect(
      accessConfig({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ADMIN_EMAILS: " , " }),
    ).toBeNull();
    expect(
      accessConfig({
        ACCESS_TEAM_DOMAIN: TEAM,
        ACCESS_AUD: AUD,
        ADMIN_EMAILS: " Founder@Example.test ,b@x.test",
      }),
    ).toEqual({
      teamDomain: TEAM,
      audience: AUD,
      admins: [ADMIN, "b@x.test"],
    });
  });

  it("accepts a valid assertion for an allowed address", async () => {
    expect(await who(await assertion())).toBe(ADMIN);
    expect(await who(await assertion({ email: "FOUNDER@example.test" }))).toBe(ADMIN);
  });

  it("refuses everything else", async () => {
    expect(await who(null)).toBeNull();
    expect(await who("not.a.token")).toBeNull();
    expect(await who(await assertion({ email: "stranger@example.test" }))).toBeNull();
    expect(await who(await assertion({ aud: ["some-other-application"] }))).toBeNull();
    expect(await who(await assertion({ iss: "https://evil.cloudflareaccess.com" }))).toBeNull();
    expect(await who(await assertion({ exp: 1_000 }))).toBeNull();
    const valid = await assertion();
    const [h = "", , sig = ""] = valid.split(".");
    const forged = `${h}.${b64url(JSON.stringify({ iss: `https://${TEAM}`, aud: [AUD], email: ADMIN, exp: 9_999_999_999 }))}.${sig}`;
    expect(await who(forged)).toBeNull();
  });
});

const ctx = () => ({ deps: world.deps, admin: ADMIN, secret: SECRET });
const get = () => handleAdmin(new Request("https://adjacent.test/admin"), ctx());
async function post(
  path: string,
  form: Record<string, string>,
  options: { csrf?: string; origin?: string } = {},
) {
  const csrf = options.csrf ?? (await csrfToken(SECRET, ADMIN, world.deps.now()));
  return handleAdmin(
    new Request(`https://adjacent.test${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(options.origin ? { origin: options.origin } : {}),
      },
      body: new URLSearchParams({ csrf, ...form }),
    }),
    ctx(),
  );
}
const cardOf = async (user: TestUser) =>
  (await world.db.select().from(cards).where(eq(cards.userId, user.id)))[0];

/** Ben's card has been reported by three people and is held for review. */
async function held() {
  const ben = await world.user("Ben");
  await ben.saveCard(CARDS.healthB);
  for (let i = 0; i < 3; i++) {
    const reporter = await world.user(`Reporter${i}`);
    await reporter.saveCard(CARDS.healthA);
    const match = (await reporter.findMatches()).data.candidates.find(
      (m) => m.first_name === "Ben",
    );
    await reporter.call("report_card", {
      match_id: match?.match_id,
      reason: "spam",
      details: "Looks like an advert",
    });
  }
  return ben;
}

describe("admin pages", () => {
  it("ignores paths that are not its own", async () => {
    expect(await handleAdmin(new Request("https://adjacent.test/administrator"), ctx())).toBeNull();
    expect(await handleAdmin(new Request("https://adjacent.test/healthz"), ctx())).toBeNull();
  });

  it("shows the numbers and the review queue, with user text escaped", async () => {
    const ben = await held();
    // Text that validation would never accept, written straight to the table:
    // the page must not trust the database either.
    await world.db
      .update(cards)
      .set({ exploring: '<img src=x onerror="alert(1)"> pretending to be a card' })
      .where(eq(cards.userId, ben.id));
    await world.db.update(users).set({ firstName: "<b>Ben</b>" }).where(eq(users.id, ben.id));

    const response = await get();
    const html = (await response?.text()) ?? "";
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(response?.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(html).toContain("Held for review (1)");
    expect(html).toContain("Looks like an advert");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<b>Ben</b>");
    expect(html).toContain("&#60;b&#62;Ben&#60;/b&#62;");
    expect(html).toContain("<td>4</td><td>3</td><td>1</td>");
  });

  it("restores a held card to search and resolves its reports", async () => {
    const ben = await held();
    const card = await cardOf(ben);
    const response = await post(`/admin/cards/${card?.id}/restore`, {});
    expect(response?.status).toBe(303);
    expect((await cardOf(ben))?.status).toBe("active");
    expect((await world.db.select().from(reports)).every((r) => r.resolvedAt !== null)).toBe(true);
    expect(world.queue.at(-1)).toEqual({ type: "card.activated", cardId: card?.id });

    const fresh = await world.user("Fresh");
    await fresh.saveCard(CARDS.healthA);
    expect((await fresh.findMatches()).data.candidates.map((m) => m.first_name)).toContain("Ben");
    // Acting on it twice does nothing.
    await post(`/admin/cards/${card?.id}/reject`, {});
    expect((await cardOf(ben))?.status).toBe("active");
  });

  it("rejects a held card, and the owner is told to revise it", async () => {
    const ben = await held();
    await post(`/admin/cards/${(await cardOf(ben))?.id}/reject`, {});
    expect((await cardOf(ben))?.status).toBe("rejected");
    expect((await ben.findMatches()).error?.code).toBe("card_rejected");
    // Saving a revised card works again, because the card is no longer held.
    expect((await ben.saveCard(CARDS.healthB)).data.status).toBe("active");
  });

  it("refuses a post without this admin's token, with another admin's, or from another site", async () => {
    const ben = await held();
    const path = `/admin/cards/${(await cardOf(ben))?.id}/restore`;
    expect((await post(path, {}, { csrf: "" }))?.status).toBe(403);
    expect(
      (
        await post(
          path,
          {},
          { csrf: await csrfToken(SECRET, "other@example.test", world.deps.now()) },
        )
      )?.status,
    ).toBe(403);
    expect((await post(path, {}, { origin: "https://evil.example" }))?.status).toBe(403);
    expect((await cardOf(ben))?.status).toBe("flagged");

    // Yesterday's token still works, so a page left open overnight is usable.
    world.advance(1);
    const yesterday = await csrfToken(SECRET, ADMIN, world.deps.now(), -1);
    expect(
      (await post(path, {}, { csrf: yesterday, origin: "https://adjacent.test" }))?.status,
    ).toBe(303);
    expect((await cardOf(ben))?.status).toBe("active");
  });
});

describe("matching two founders by hand", () => {
  const REASON = "You both work on rural clinics and each has the skills the other lacks.";

  /** Asha, and Rob in an unrelated field whom similarity would never surface, behind a crowd on Asha's topic. */
  async function strangers() {
    const asha = await world.user("Asha");
    const rob = await world.user("Rob");
    await asha.saveCard(CARDS.healthA);
    await rob.saveCard(CARDS.robots);
    for (let i = 0; i < 24; i++) {
      const twin = await world.user(`Twin${i}`);
      await twin.saveCard(CARDS.healthA);
    }
    world.queue.length = 0;
    return { asha, rob, a: (await cardOf(asha))?.id ?? "", b: (await cardOf(rob))?.id ?? "" };
  }

  it("makes each appear in the other's search with the admin's reason, and emails both", async () => {
    const { asha, rob, a, b } = await strangers();
    const before = (await asha.findMatches()).data.candidates;
    expect(before[0]?.first_name).not.toBe("Rob");
    expect(before.every((c) => c.team_note === undefined)).toBe(true);

    const response = await post("/admin/match", { card_a: a, card_b: b, reason: REASON });
    expect(decodeURIComponent(response?.headers.get("location") ?? "")).toContain(
      "Match suggested",
    );

    const forAsha = (await asha.findMatches()).data.candidates.find((m) => m.first_name === "Rob");
    const forRob = (await rob.findMatches()).data.candidates.find((m) => m.first_name === "Asha");
    expect(forAsha?.team_note).toBe(REASON);
    expect(forRob?.team_note).toBe(REASON);
    // A hand-made suggestion leads the list.
    expect((await asha.findMatches()).data.candidates[0]?.first_name).toBe("Rob");

    const alerts = world.queue.flatMap((job) =>
      job.type === "email" && job.email.kind === "match_alert" ? [job.email] : [],
    );
    expect(alerts.map((e) => `${e.kind}:${e.to}`).sort()).toEqual([
      `match_alert:${asha.email}`,
      `match_alert:${rob.email}`,
    ]);
    // No introduction exists: each still has to ask.
    expect((await asha.call<{ intros: unknown[] }>("list_intros")).data.intros).toEqual([]);
  });

  it("lapses when either founder changes their card", async () => {
    const { asha, rob, a, b } = await strangers();
    await post("/admin/match", { card_a: a, card_b: b, reason: REASON });
    await rob.saveCard({
      ...CARDS.robots,
      offering: "Firmware development skills and a small machine shop",
    });
    // He may still be returned as an ordinary candidate, but no longer as a suggestion.
    const after = (await asha.findMatches()).data.candidates;
    expect(after.every((c) => c.team_note === undefined)).toBe(true);
    expect(after[0]?.first_name).not.toBe("Rob");
  });

  it("refuses a reason with markup or links, the same card twice, and cards that are not live", async () => {
    const { a, b, rob } = await strangers();
    const message = async (form: Record<string, string>) =>
      decodeURIComponent((await post("/admin/match", form))?.headers.get("location") ?? "");

    expect(
      await message({ card_a: a, card_b: b, reason: "See <b>this</b> person now please" }),
    ).toContain("plain sentence");
    expect(
      await message({ card_a: a, card_b: b, reason: "Details at https://evil.example for you" }),
    ).toContain("plain sentence");
    expect(await message({ card_a: a, card_b: a, reason: REASON })).toContain("same person");
    await rob.call("set_card_status", { action: "pause" });
    expect(await message({ card_a: a, card_b: b, reason: REASON })).toContain("not live");
    expect(await world.db.select().from(rerankCache)).toHaveLength(0);
    expect(world.queue).toHaveLength(0);
  });

  it("does not email someone who has turned alerts off", async () => {
    const { asha, rob, a, b } = await strangers();
    await world.db.update(users).set({ alertsOptOut: true }).where(eq(users.id, rob.id));
    await post("/admin/match", { card_a: a, card_b: b, reason: REASON });
    const alerts = world.queue.flatMap((job) =>
      job.type === "email" && job.email.kind === "match_alert" ? [job.email.to] : [],
    );
    expect(alerts).toEqual([asha.email]);
  });
});
