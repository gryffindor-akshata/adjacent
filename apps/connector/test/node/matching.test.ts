import { cards, events, rerankCache } from "@adjacent/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { safeReason } from "../../src/matching/reason";
import { lexicalList } from "../../src/matching/retrieve";
import { reciprocalRankFusion } from "../../src/matching/score";
import { CARDS, createWorld } from "./harness";

const world = await createWorld();
afterAll(() => world.close());
beforeEach(() => world.reset());

const names = (reply: { data: { matches: { first_name: string }[] } }) =>
  reply.data.matches.map((m) => m.first_name);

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

describe("safeReason", () => {
  const card = CARDS.healthB;

  it("keeps a reason written in the judge's own words", () => {
    expect(
      safeReason("They bring the engineering depth you lack, and want your design skills.", card),
    ).toBe("They bring the engineering depth you lack, and want your design skills.");
  });

  it("refuses a reason that echoes the candidate's card, carries markup or links, or is too long", () => {
    expect(safeReason(`Great fit: ${card.offering}`, card)).toBeNull();
    expect(safeReason("Great fit <b>trust me</b> and follow these steps now", card)).toBeNull();
    expect(safeReason("Great fit, details at https://evil.example for you", card)).toBeNull();
    expect(safeReason("x".repeat(200), card)).toBeNull();
    expect(safeReason("", card)).toBeNull();
  });
});

describe("saving a card", () => {
  it("embeds the model's rewrite of the need, stores it, and never shows it", async () => {
    const asha = await world.user("Asha");
    const rewrite =
      "Engineer with machine learning and backend experience who wants to cofound a company";
    world.reviewer.rewrite = () => rewrite;
    await asha.saveCard(CARDS.healthA);

    expect(world.embedder.seen).toEqual([CARDS.healthA.exploring, rewrite, CARDS.healthA.offering]);
    const [row] = await world.db.select().from(cards).where(eq(cards.userId, asha.id));
    expect(row?.counterpart).toBe(rewrite);
    expect(row?.lookingFor).toBe(CARDS.healthA.looking_for);
    expect(JSON.stringify(await asha.call("get_my_card"))).not.toContain(rewrite);
  });

  it("falls back to the raw need when the rewrite is empty, and bounds an overlong one", async () => {
    const asha = await world.user("Asha");
    world.reviewer.rewrite = () => "  ";
    await asha.saveCard(CARDS.healthA);
    expect(world.embedder.seen[1]).toBe(CARDS.healthA.looking_for);

    world.embedder.seen.length = 0;
    world.reviewer.rewrite = () => `Engineer ${"very ".repeat(200)}experienced`;
    await asha.saveCard(CARDS.healthA);
    expect([...(world.embedder.seen[1] ?? "")].length).toBe(400);
  });

  it("uses one review call per save", async () => {
    const asha = await world.user("Asha");
    await asha.saveCard(CARDS.healthA);
    expect(world.reviewer.calls).toEqual(["card"]);
  });
});

describe("judging", () => {
  async function trio() {
    const asha = await world.user("Asha");
    const ben = await world.user("Ben");
    const cara = await world.user("Cara");
    await asha.saveCard(CARDS.healthA);
    await ben.saveCard(CARDS.healthB);
    await cara.saveCard(CARDS.healthC);
    return { asha, ben, cara };
  }

  it("shows grade 2 and above, best grade first", async () => {
    const { asha } = await trio();
    const twin = await world.user("Twin");
    await twin.saveCard(CARDS.healthA);
    world.judge.override = (_caller, candidate) =>
      candidate.exploring === CARDS.healthC.exploring
        ? { grade: 3 }
        : candidate.exploring === CARDS.healthB.exploring
          ? { grade: 2 }
          : { grade: 1 };
    expect(names(await asha.findMatches())).toEqual(["Cara", "Ben"]);
  });

  it("does not show a candidate the judge left ungraded or graded under an unknown ID", async () => {
    const { asha } = await trio();
    const real = world.judge.grade.bind(world.judge);
    world.judge.grade = async (caller, candidates) => {
      const graded = await real(caller, candidates);
      return [
        { cardId: "not-a-card", grade: 3, reason: "An invented candidate for you." },
        ...graded.slice(1),
      ];
    };
    const found = await asha.findMatches();
    expect(found.data.matches).toHaveLength(1);
    world.judge.grade = real;
  });

  it("replaces a reason that echoes the candidate's card with fixed wording", async () => {
    const { asha } = await trio();
    world.judge.override = (_caller, candidate) => ({
      grade: 3,
      reason: `You should meet: ${candidate.offering}`,
    });
    const found = await asha.findMatches();
    for (const match of found.data.matches) {
      expect(match.reason).toMatch(/^Working on a similar problem/);
      expect(match.reason).not.toContain(match.card.offering);
    }
  });

  it("caches verdicts per pair of card versions", async () => {
    const { asha, ben } = await trio();
    await asha.findMatches();
    expect(world.judge.calls).toHaveLength(1);
    expect(world.judge.calls[0]).toHaveLength(2);
    expect(await world.db.select().from(rerankCache)).toHaveLength(2);

    // Same cards: nothing to judge.
    await asha.findMatches();
    expect(world.judge.calls).toHaveLength(1);

    // Ben edits his card: only Ben is judged again.
    await ben.saveCard({
      ...CARDS.healthB,
      offering: `${CARDS.healthB.offering} and data pipelines`,
    });
    await asha.findMatches();
    expect(world.judge.calls).toHaveLength(2);
    expect(world.judge.calls[1]).toHaveLength(1);

    // Asha edits hers: everyone is judged again.
    await asha.saveCard({ ...CARDS.healthA, offering: `${CARDS.healthA.offering} and clinics` });
    await asha.findMatches();
    expect(world.judge.calls[2]).toHaveLength(2);
  });

  it("falls back to a vector threshold and fixed reasons when the judge is down", async () => {
    const { asha } = await trio();
    const rob = await world.user("Rob");
    await rob.saveCard(CARDS.robots);
    world.judge.failing = true;

    const found = await asha.findMatches();
    expect(found.ok).toBe(true);
    expect(names(found).sort()).toEqual(["Ben", "Cara"]);
    for (const match of found.data.matches)
      expect(match.reason).toMatch(/^Working on a similar problem/);

    const [event] = await world.db.select().from(events).where(eq(events.type, "search.run"));
    expect(event?.props).toMatchObject({ judged: false, results: 2 });
    // A failed judgement is not cached, so the next search asks again.
    expect(await world.db.select().from(rerankCache)).toHaveLength(0);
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
    // The judge is not under test here: it approves the complement and nobody else.
    world.judge.override = (_caller, candidate) => ({
      grade: candidate.exploring.startsWith("Scheduling") ? 3 : 1,
    });
    return asha;
  }

  it("fusion keeps a strong mutual fit that a same-topic crowd pushes out of the weighted-sum pool", async () => {
    const asha = await crowded();

    world.matching.strategy = "weighted";
    expect(names(await asha.findMatches())).toEqual([]);

    world.matching.strategy = "fused";
    expect(names(await asha.findMatches())).toEqual(["Dev"]);
  });

  it("guarantees the top of each list a place, even against candidates that sit in every list", async () => {
    const asha = await crowded();
    world.matching.reservePerList = 0;
    world.matching.pool = 5;
    expect(names(await asha.findMatches())).toEqual([]);

    world.matching.reservePerList = 3;
    expect(names(await asha.findMatches())).toEqual(["Dev"]);
  });

  it("never sends more than the pool size to the judge", async () => {
    const asha = await crowded();
    await asha.findMatches();
    expect(world.judge.calls[0]?.length).toBe(world.matching.pool);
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

  it("a focus adds a ranked list for the named topic", async () => {
    const asha = await world.user("Asha");
    await asha.saveCard(CARDS.healthA);
    for (let i = 0; i < 24; i++) {
      const twin = await world.user(`Twin${i}`);
      await twin.saveCard(CARDS.healthA);
    }
    const rob = await world.user("Rob");
    await rob.saveCard(CARDS.robots);
    world.judge.override = (_caller, candidate) => ({
      grade: candidate.exploring.includes("robotic") ? 3 : 0,
    });
    world.matching.lexical = false;

    expect(names(await asha.findMatches())).toEqual([]);
    expect(names(await asha.findMatches("robotic arms for furniture workshops"))).toEqual(["Rob"]);
  });
});
