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

    // A real user's search reaches every demo card. Whether two cards fit is the
    // judge's call; the word-overlap fake cannot see paraphrase, so it is scripted here.
    const visitor = await world.user("Visitor");
    await visitor.saveCard(priya.card);
    world.judge.override = (_caller, card) =>
      card.offering.startsWith("Backend engineering") ? { grade: 3 } : { grade: 0 };
    const found = await visitor.findMatches();
    expect(world.judge.calls.at(-1)).toHaveLength(SEED_FOUNDERS.length);
    expect(found.data.matches.map((m) => m.first_name)).toEqual(["Marcus"]);
  });

  it("every demo card passes the same validation as a user's card", async () => {
    for (const founder of SEED_FOUNDERS) {
      const user = await world.user(`Check${founder.firstName}`);
      expect((await user.saveCard(founder.card)).ok, founder.key).toBe(true);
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
