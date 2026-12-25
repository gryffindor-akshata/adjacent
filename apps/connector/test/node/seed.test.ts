import { cards, users } from "@adjacent/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { removeDemo, SEED_FOUNDERS, seedAddress, seedDemo } from "../../scripts/seed-core";
import { createWorld } from "./harness";

const world = await createWorld();
afterAll(() => world.close());
beforeEach(() => world.reset());

const [priya] = SEED_FOUNDERS as [(typeof SEED_FOUNDERS)[number]];

describe("demo data", () => {
  it("routes demo email to one real inbox, or nowhere", () => {
    expect(seedAddress("You@Example.com", priya)).toBe("you+adjacent-demo-priya@example.com");
    expect(seedAddress("you+other@example.com", priya)).toBe("you+adjacent-demo-priya@example.com");
    expect(seedAddress(undefined, priya)).toBe("adjacent-demo-priya@demo.invalid");
    expect(() => seedAddress("not-an-address", priya)).toThrow();
  });

  it("creates live, searchable demo founders, and is safe to run again", async () => {
    expect(await seedDemo(world.deps, { inbox: "you@example.com" })).toEqual({
      created: SEED_FOUNDERS.length,
      updated: 0,
    });
    expect(await seedDemo(world.deps, { inbox: "you@example.com" })).toEqual({
      created: 0,
      updated: SEED_FOUNDERS.length,
    });
    expect(await world.db.select().from(users)).toHaveLength(SEED_FOUNDERS.length);
    const rows = await world.db.select().from(cards);
    expect(
      rows.every(
        (c) => c.status === "active" && c.embExploring?.length === 1024 && c.version === 2,
      ),
    ).toBe(true);

    expect(rows.every((c) => (c.counterpart ?? "").length >= 20)).toBe(true);

    // A real user's search reaches the demo founders. Which of them is worth
    // an introduction is the assistant's call, not this server's.
    world.matching.candidateFloor = -1;
    const visitor = await world.user("Visitor");
    await visitor.saveCard(priya.card);
    const found = await visitor.findMatches();
    expect(found.data.candidates).toHaveLength(SEED_FOUNDERS.length);
  });

  it("every demo card and profile passes the same validation as a user's", async () => {
    for (const founder of SEED_FOUNDERS) {
      const user = await world.user(`Check${founder.firstName}`);
      const reply = await user.saveCard({ ...founder.card, looking_for_profile: founder.profile });
      expect(reply.ok, founder.key).toBe(true);
    }
  });

  it("removes demo founders without touching real users", async () => {
    await seedDemo(world.deps);
    const real = await world.user("Real");
    expect(await removeDemo(world.deps)).toBe(SEED_FOUNDERS.length);
    expect((await world.db.select().from(users)).map((u) => u.id)).toEqual([real.id]);
    expect(await world.db.select().from(cards)).toHaveLength(0);
  });
});
