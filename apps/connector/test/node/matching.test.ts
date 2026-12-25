import { cards, events, impressions } from "@adjacent/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { lexicalList } from "../../src/matching/retrieve";
import { reciprocalRankFusion } from "../../src/matching/score";
import { JUDGING_GUIDE } from "../../src/mcp/tools/matches";
import { CARDS, createWorld } from "./harness";

const world = await createWorld();
afterAll(() => world.close());
beforeEach(() => world.reset());

const names = (reply: { data: { candidates: { first_name: string }[] } }) =>
  reply.data.candidates.map((m) => m.first_name);

const PROFILE =
  "Engineer with machine learning and backend experience who wants to cofound a company";

describe("reciprocalRankFusion", () => {
  it("rewards agreement between lists over a single first place", () => {
    const fused = reciprocalRankFusion([
      ["a", "b", "c"],
      ["b", "a", "d"],
      ["e", "b"],
    ]);
    expect(fused[0]).toBe("b");
    expect(fused.slice(0, 2)).toEqual(["b", "a"]);
    expect(new Set(fused)).toEqual(new Set(["a", "b", "c", "d", "e"]));
  });

  it("is deterministic on ties and tolerates empty lists", () => {
    expect(reciprocalRankFusion([["y"], ["x"]])).toEqual(["x", "y"]);
    expect(reciprocalRankFusion([[], []])).toEqual([]);
  });
});

describe("saving a card", () => {
  it("embeds the assistant's profile of the need, stores it, and never shows it", async () => {
    const asha = await world.user("Asha");
    const ben = await world.user("Ben");
    await ben.saveCard(CARDS.healthB);
    world.embedder.seen.length = 0;
    await asha.saveCard({ ...CARDS.healthA, looking_for_profile: PROFILE });

    expect(world.embedder.seen).toEqual([CARDS.healthA.exploring, PROFILE, CARDS.healthA.offering]);
    const [row] = await world.db.select().from(cards).where(eq(cards.userId, asha.id));
    expect(row?.counterpart).toBe(PROFILE);
    expect(row?.lookingFor).toBe(CARDS.healthA.looking_for);
    // Not to its owner, and not to anyone who is shown the card.
    expect(JSON.stringify(await asha.call("get_my_card"))).not.toContain(PROFILE);
    expect(JSON.stringify(await ben.findMatches())).not.toContain(PROFILE);
  });

  it("embeds the need as written when no profile is sent", async () => {
    const asha = await world.user("Asha");
    await asha.saveCard(CARDS.healthA);
    expect(world.embedder.seen[1]).toBe(CARDS.healthA.looking_for);

    world.embedder.seen.length = 0;
    await asha.saveCard({ ...CARDS.healthA, looking_for_profile: "   " });
    expect(world.embedder.seen[1]).toBe(CARDS.healthA.looking_for);
    const [row] = await world.db.select().from(cards).where(eq(cards.userId, asha.id));
    expect(row?.counterpart).toBeNull();
  });

  it("holds the profile to the card rules, so it cannot be stuffed", async () => {
    const asha = await world.user("Asha");
    for (const bad of [
      `Engineer ${"founder investor designer marketer ".repeat(20)}`,
      "Engineer who can be reached at https://example.com/me any time",
      "Engineer, write to me at someone@example.com for details",
      "Too short",
    ]) {
      const reply = await asha.saveCard({ ...CARDS.healthA, looking_for_profile: bad });
      expect(reply.error?.code, bad).toBe("validation_failed");
      expect(reply.error?.fields).toHaveProperty("looking_for_profile");
    }
    expect(await world.db.select().from(cards)).toHaveLength(0);
  });

  it("stores the card as pending when embeddings are down, and the queue finishes it with the same profile", async () => {
    const asha = await world.user("Asha");
    world.embedder.failing = true;
    const reply = await asha.saveCard({ ...CARDS.healthA, looking_for_profile: PROFILE });
    expect(reply.data.status).toBe("pending");
    expect(world.queue.map((j) => j.type)).toEqual(["card.finish"]);
    const [row] = await world.db.select().from(cards).where(eq(cards.userId, asha.id));
    expect(row?.counterpart).toBe(PROFILE);
  });
});

describe("handing candidates to the assistant", () => {
  async function trio() {
    const asha = await world.user("Asha");
    const ben = await world.user("Ben");
    const cara = await world.user("Cara");
    await asha.saveCard(CARDS.healthA);
    await ben.saveCard(CARDS.healthB);
    await cara.saveCard(CARDS.healthC);
    return { asha, ben, cara };
  }

  it("returns the caller's card, the candidates and how many to show, and nothing else about them", async () => {
    const { asha } = await trio();
    const found = await asha.findMatches();
    expect(found.data.your_card).toEqual(CARDS.healthA);
    expect(found.data.show_at_most).toBe(5);
    expect(names(found).sort()).toEqual(["Ben", "Cara"]);
    for (const candidate of found.data.candidates) {
      expect(Object.keys(candidate)).toEqual(["match_id", "first_name", "card"]);
      expect(Object.keys(candidate.card)).toEqual(["exploring", "looking_for", "offering"]);
    }
  });

  it("tells the assistant, in the tool description and in the result, that it makes the choice", async () => {
    const { asha } = await trio();
    const { tools } = await asha.client.listTools();
    const tool = tools.find((t) => t.name === "find_matches");
    expect(tool?.description).toContain(JUDGING_GUIDE);
    expect(JUDGING_GUIDE).toMatch(/CANDIDATES, not recommendations/);
    expect(JUDGING_GUIDE).toMatch(/Never pad the list/);

    const found = await asha.findMatches();
    expect(found.text).toMatch(/2 candidates to judge/);
    expect(found.text).toMatch(/Show at most 5/);
    expect(found.text).toContain(`looking_for: ${CARDS.healthA.looking_for}`);
  });

  it("returns everyone in the pool by default, and leaves the rejecting to the assistant", async () => {
    const { asha } = await trio();
    const rob = await world.user("Rob");
    await rob.saveCard(CARDS.robots);
    expect(world.matching.candidateFloor).toBe(0);
    expect(names(await asha.findMatches()).sort()).toEqual(["Ben", "Cara", "Rob"]);
  });

  it("with a floor set, drops only cards with nothing in common on any signal", async () => {
    const { asha } = await trio();
    const rob = await world.user("Rob");
    await rob.saveCard(CARDS.robots);
    // Another field entirely, but he offers what she needs and needs what she offers.
    const dev = await world.user("Dev");
    await dev.saveCard({
      exploring: "Scheduling software for independent veterinary clinics in rural towns",
      looking_for: CARDS.healthB.looking_for,
      offering: CARDS.healthB.offering,
    });
    // Same idea as hers, nothing to give her: topic alone carries the card.
    const twin = await world.user("Twin");
    await twin.saveCard(CARDS.healthA);

    world.matching.candidateFloor = 0.4;
    const kept = names(await asha.findMatches());
    expect(kept).toContain("Dev");
    expect(kept).toContain("Twin");
    expect(kept).toContain("Ben");
    expect(kept).not.toContain("Rob");
  });

  it("never returns more than the pool, however many cards are close", async () => {
    const asha = await world.user("Asha");
    await asha.saveCard(CARDS.healthA);
    for (let i = 0; i < 26; i++) {
      const other = await world.user(`Other${i}`);
      await other.saveCard(i % 2 === 0 ? CARDS.healthB : CARDS.healthC);
    }
    const found = await asha.findMatches();
    expect(found.data.candidates).toHaveLength(world.matching.pool);
    expect(world.matching.pool).toBe(20);
  });

  it("records every candidate as shown, so any of them can be asked for an introduction", async () => {
    const { asha } = await trio();
    const found = await asha.findMatches();
    expect(await world.db.select().from(impressions)).toHaveLength(2);
    for (const candidate of found.data.candidates) {
      const reply = await asha.call("request_intro", {
        match_id: candidate.match_id,
        note: "I would like to compare notes on what you have learned so far.",
      });
      expect(reply.ok, candidate.first_name).toBe(true);
    }
  });

  it("sends no card text to any model: the only embedding call on search is a focus", async () => {
    const { asha } = await trio();
    world.embedder.seen.length = 0;
    await asha.findMatches();
    expect(world.embedder.seen).toEqual([]);
    await asha.findMatches("insurance plans for immigrants");
    expect(world.embedder.seen).toEqual(["insurance plans for immigrants"]);
  });

  it("registers the caller for an email unless something strong came back", async () => {
    const asha = await world.user("Asha");
    await asha.saveCard(CARDS.healthA);
    const waiting = async () =>
      (await world.db.select().from(cards).where(eq(cards.userId, asha.id)))[0]?.notifyOnMatch;

    // Nobody at all.
    expect((await asha.findMatches()).data.notify_when_available).toBe(true);
    expect(await waiting()).toBe(true);

    // Someone on the same topic who needs the same things: a candidate, not a strong match.
    const twin = await world.user("Twin");
    await twin.saveCard(CARDS.healthA);
    const weak = await asha.findMatches();
    expect(names(weak)).toEqual(["Twin"]);
    expect(weak.data.notify_when_available).toBe(true);
    expect(weak.text).toMatch(/email if a stronger match/);

    // Her complement.
    const ben = await world.user("Ben");
    await ben.saveCard(CARDS.healthB);
    const strong = await asha.findMatches();
    expect(names(strong)).toContain("Ben");
    expect(strong.data.notify_when_available).toBe(false);
    expect(await waiting()).toBe(false);

    const runs = await world.db.select().from(events).where(eq(events.type, "search.run"));
    expect(runs.map((e) => (e.props as { strong: boolean }).strong)).toEqual([false, false, true]);
  });
});

describe("retrieval", () => {
  /** A caller, a crowd on the caller's exact topic with nothing to offer them, and one off-topic complement. */
  async function crowded() {
    const asha = await world.user("Asha");
    await asha.saveCard(CARDS.healthA);
    for (let i = 0; i < 24; i++) {
      const twin = await world.user(`Twin${i}`);
      await twin.saveCard(CARDS.healthA);
    }
    const dev = await world.user("Dev");
    await dev.saveCard({
      exploring: "Scheduling software for independent veterinary clinics in rural towns",
      looking_for: CARDS.healthB.looking_for,
      offering: CARDS.healthB.offering,
    });
    return asha;
  }

  it("fusion keeps a strong mutual fit that a same-topic crowd pushes out of the weighted-sum pool", async () => {
    const asha = await crowded();

    world.matching.strategy = "weighted";
    expect(names(await asha.findMatches())).not.toContain("Dev");

    world.matching.strategy = "fused";
    expect(names(await asha.findMatches())).toContain("Dev");
  });

  it("guarantees the top of each list a place, even against candidates that sit in every list", async () => {
    const asha = await crowded();
    world.matching.reservePerList = 0;
    world.matching.pool = 5;
    expect(names(await asha.findMatches())).not.toContain("Dev");

    world.matching.reservePerList = 3;
    expect(names(await asha.findMatches())).toContain("Dev");
  });

  it("lexical list finds cards sharing a rare term and respects eligibility", async () => {
    const asha = await world.user("Asha");
    await asha.saveCard({
      exploring: "Automating HIPAA audits for small dental practices across Ohio",
      looking_for: CARDS.healthA.looking_for,
      offering: CARDS.healthA.offering,
    });
    const hit = await world.user("Hit");
    await hit.saveCard({
      exploring: "Billing reconciliation for regional freight carriers and brokers",
      looking_for: "A sales lead who has sold to logistics companies before",
      offering: "Years of HIPAA compliance consulting plus a network of clinic owners",
    });
    const miss = await world.user("Miss");
    await miss.saveCard(CARDS.robots);
    const paused = await world.user("Paused");
    await paused.saveCard({
      ...CARDS.robots,
      offering: "Deep HIPAA expertise and firmware development skills",
    });
    await paused.call("set_card_status", { action: "pause" });

    const ids = await lexicalList(world.deps, asha.id, 10);
    const cardOf = async (userId: string) =>
      (await world.db.select().from(cards).where(eq(cards.userId, userId)))[0]?.id;
    // The rare shared term wins. "Miss" also appears, lower, on the strength of
    // one ordinary shared word: this ranking has no notion of term rarity.
    expect(ids[0]).toBe(await cardOf(hit.id));
    expect(ids).not.toContain(await cardOf(paused.id));
    expect(ids).not.toContain(await cardOf(asha.id));
  });

  it("can be switched off, leaving the dense lists", async () => {
    const asha = await world.user("Asha");
    const ben = await world.user("Ben");
    await asha.saveCard(CARDS.healthA);
    await ben.saveCard(CARDS.healthB);
    world.matching.lexical = false;
    expect(names(await asha.findMatches())).toEqual(["Ben"]);
  });

  it("a focus brings in a card on the named topic that the caller's own card would never reach", async () => {
    const asha = await world.user("Asha");
    await asha.saveCard(CARDS.healthA);
    for (let i = 0; i < 24; i++) {
      const twin = await world.user(`Twin${i}`);
      await twin.saveCard(CARDS.healthA);
    }
    const rob = await world.user("Rob");
    await rob.saveCard(CARDS.robots);
    world.matching.lexical = false;

    expect(names(await asha.findMatches())).not.toContain("Rob");
    // Even with a floor that her own card's signals would not clear for him.
    world.matching.candidateFloor = 0.4;
    expect(names(await asha.findMatches())).not.toContain("Rob");
    expect(names(await asha.findMatches("robotic arms for furniture workshops"))).toContain("Rob");
  });
});
