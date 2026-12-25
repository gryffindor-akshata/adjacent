/**
 * Offline evaluation of retrieval.
 *
 *   pnpm --filter @adjacent/connector eval
 *
 * The server's job is to put the right candidates in front of the caller's
 * assistant, which makes the final choice. So this measures what the server
 * returns: how many of the people worth meeting are among the candidates, and
 * how much else comes with them. It runs the real save and search code against
 * an in-process Postgres for each configuration, with the labels in ./cards.ts.
 *
 *   EMBED_BASE_URL, EMBED_API_KEY, EMBED_MODEL, EMBED_DIM   any OpenAI-compatible embeddings endpoint
 *   EMBED_REQUEST_DIMENSIONS=1                              ask the model for EMBED_DIM-wide vectors
 *
 * With none set it uses a word-overlap embedder. That checks the plumbing and
 * nothing else: do not read model quality, or floor values, into those numbers.
 *
 * NOT MEASURED: the assistant's choice among the candidates, and the effect of
 * the assistant-written looking_for_profile. Both happen in someone else's
 * model. "ceiling" is what a perfect chooser would show from these candidates.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Db, EMBED_DIM, schema, users } from "@adjacent/db";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { saveCard } from "../src/core/cards";
import { findMatches } from "../src/core/matches";
import { uuidv7 } from "../src/ids";
import { DEFAULT_MATCHING, type Deps, type Embedder, type MatchingConfig } from "../src/ports";
import { openAiCompatibleEmbedder } from "../src/providers/embedders";
import { HashingEmbedder } from "../test/node/harness";
import { EVAL_CARDS, type EvalCard, label } from "./cards";

const MIGRATIONS = fileURLToPath(new URL("../../../packages/db/migrations", import.meta.url));
const env = process.env;

type Variant = { name: string; matching: Partial<MatchingConfig> };

const embedder: Embedder =
  env.EMBED_BASE_URL && env.EMBED_API_KEY && env.EMBED_MODEL
    ? openAiCompatibleEmbedder({
        baseUrl: env.EMBED_BASE_URL,
        apiKey: env.EMBED_API_KEY,
        model: env.EMBED_MODEL,
        dim: Number(env.EMBED_DIM ?? EMBED_DIM),
        requestDimensions: env.EMBED_REQUEST_DIMENSIONS === "1",
        fetch,
      })
    : new HashingEmbedder();

const VARIANTS: Variant[] = [
  { name: "weighted sum (baseline)", matching: { strategy: "weighted" } },
  { name: "fused, dense only", matching: { lexical: false } },
  { name: "fused + lexical (default)", matching: {} },
  { name: "  pool 10", matching: { pool: 10, reservePerList: 2 } },
  // Calibration. The floors are absolute similarities, so the right values
  // depend on the embedding model. Pick the candidate floor where recall is
  // still near the "no floor" row and "shown|none" has dropped; pick the strong
  // floor where "wait|none" is high and "wait|mutual" is low.
  { name: "  no floor", matching: { candidateFloor: -1 } },
  ...[0.2, 0.3, 0.4, 0.5, 0.6].map((f) => ({
    name: `  candidate floor ${f.toFixed(2)}`,
    matching: { candidateFloor: f },
  })),
  ...[0.3, 0.4, 0.5, 0.6, 0.7].map((f) => ({
    name: `  strong floor ${f.toFixed(2)}`,
    matching: { candidateFloor: -1, strongFloor: f },
  })),
];

const unavailable = async (): Promise<never> => {
  throw new Error("not used in the evaluation");
};

async function buildWorld(variant: Variant) {
  const pg = new PGlite({ extensions: { vector } });
  const db = drizzle(pg, { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS });
  if (embedder.dim !== EMBED_DIM) {
    // Lets models of other widths be compared without touching the real schema.
    for (const column of ["emb_exploring", "emb_looking_for", "emb_offering"]) {
      await db.execute(
        sql.raw(`alter table cards alter column ${column} type vector(${embedder.dim})`),
      );
    }
  }

  const deps: Deps = {
    db: db as unknown as Db,
    sessions: { revokeAll: unavailable },
    embedder,
    matching: { ...DEFAULT_MATCHING, ...variant.matching },
    mailer: { send: unavailable },
    jobs: { async enqueue() {} },
    now: () => new Date("2027-01-10T12:00:00Z"),
  };

  const userOf = new Map<string, string>();
  for (const entry of EVAL_CARDS) {
    const id = uuidv7();
    await db.insert(users).values({
      id,
      googleSub: entry.id,
      email: `${entry.id.replace(/[^a-z0-9]/gi, ".")}@eval.test`,
      firstName: "Founder",
      fullName: "Founder",
    });
    const saved = await saveCard(deps, id, entry.card);
    if (saved.status !== "active")
      throw new Error(`card ${entry.id} did not become active (${saved.status})`);
    userOf.set(entry.id, id);
  }
  return { pg, deps, userOf };
}

const gain = (grade: number) => 2 ** grade - 1;

function dcg(grades: number[]): number {
  return grades.reduce((sum, grade, index) => sum + gain(grade) / Math.log2(index + 2), 0);
}

type QueryResult = {
  id: string;
  /** Labels of the returned candidates, in the order returned. */
  returned: number[];
  /** Labels of every other card, best first. */
  all: number[];
  waiting: boolean;
};

async function evaluate(variant: Variant): Promise<QueryResult[]> {
  const world = await buildWorld(variant);
  const results: QueryResult[] = [];
  for (const query of EVAL_CARDS) {
    const userId = world.userOf.get(query.id) as string;
    const others = EVAL_CARDS.filter((c) => c.id !== query.id);
    const byText = new Map(others.map((c) => [c.card.exploring + c.card.offering, c]));
    const found = await findMatches(world.deps, userId, {});
    results.push({
      id: query.id,
      returned: found.candidates.map((c) =>
        label(query, byText.get(c.card.exploring + c.card.offering) as EvalCard),
      ),
      all: others.map((c) => label(query, c)).sort((a, b) => b - a),
      waiting: found.notify_when_available,
    });
  }
  await world.pg.close();
  return results;
}

const mean = (values: number[]) =>
  values.length ? values.reduce((a, b) => a + b, 0) / values.length : Number.NaN;

/** 95% interval by resampling queries. With this few queries the intervals are wide; believe them. */
function bootstrap(values: number[], rounds = 2000): [number, number] {
  if (values.length === 0) return [Number.NaN, Number.NaN];
  let seed = 42;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) % 2 ** 32;
    return seed / 2 ** 32;
  };
  const means: number[] = [];
  for (let r = 0; r < rounds; r++) {
    let sum = 0;
    for (let i = 0; i < values.length; i++)
      sum += values[Math.floor(random() * values.length)] as number;
    means.push(sum / values.length);
  }
  means.sort((a, b) => a - b);
  return [means[Math.floor(rounds * 0.025)] as number, means[Math.floor(rounds * 0.975)] as number];
}

function summarise(results: QueryResult[]) {
  const shown = DEFAULT_MATCHING.maxShown;
  const good = (grades: number[]) => grades.filter((g) => g >= 2).length;
  const answerable = results.filter((r) => good(r.all) > 0);
  const unanswerable = results.filter((r) => good(r.all) === 0);
  const withMutual = results.filter((r) => r.all.includes(3));

  const recall = answerable.map((r) => good(r.returned) / good(r.all));
  // What a perfect chooser would show from the candidates, against the best possible five.
  const ceiling = answerable.map((r) => {
    const best = [...r.returned].sort((a, b) => b - a).slice(0, shown);
    return dcg(best) / dcg(r.all.slice(0, shown));
  });
  return {
    queries: results.length,
    answerable: answerable.length,
    // Share of the people worth meeting who are among the candidates.
    recall: mean(recall),
    recallCi: bootstrap(recall),
    // The same, for people where both sides would benefit.
    recallMutual: mean(
      withMutual.map(
        (r) => r.returned.filter((g) => g === 3).length / r.all.filter((g) => g === 3).length,
      ),
    ),
    // Share of the candidates that are worth showing: what the assistant has to sift.
    precision: mean(
      answerable
        .filter((r) => r.returned.length > 0)
        .map((r) => good(r.returned) / r.returned.length),
    ),
    // Order as returned, top five, graded gains. Matters if an assistant just takes the first few.
    ndcgAsReturned: mean(
      answerable.map((r) => dcg(r.returned.slice(0, shown)) / dcg(r.all.slice(0, shown))),
    ),
    ceiling: mean(ceiling),
    ceilingCi: bootstrap(ceiling),
    // Cards exposed per search.
    returned: mean(results.map((r) => r.returned.length)),
    // With nothing to find: how many candidates come back anyway, and is the caller left waiting.
    returnedWhenNone: mean(unanswerable.map((r) => r.returned.length)),
    waitingWhenNone: mean(unanswerable.map((r) => (r.waiting ? 1 : 0))),
    // With a mutual match available: is the caller (wrongly) left waiting.
    waitingDespiteMutual: mean(withMutual.map((r) => (r.waiting ? 1 : 0))),
  };
}

const pct = (value: number) =>
  Number.isNaN(value) ? "  n/a" : `${(value * 100).toFixed(0).padStart(4)}%`;
const ci = ([low, high]: [number, number]) => `${pct(low).trim()}-${pct(high).trim()}`;
const num = (value: number) => (Number.isNaN(value) ? " n/a" : value.toFixed(1).padStart(4));

const report: Record<string, unknown>[] = [];
console.log(`Embedder: ${embedder.model} (${embedder.dim} dims)`);
console.log(`Cards: ${EVAL_CARDS.length}, each used once as the query.\n`);
console.log(
  `${"configuration".padEnd(28)}recall (95% CI)  mutual  precis  nDCG@5  ceiling (95% CI)  shown  shown|none  wait|none  wait|mutual`,
);
for (const variant of VARIANTS) {
  const s = summarise(await evaluate(variant));
  report.push({ variant: variant.name.trim(), ...s });
  console.log(
    `${variant.name.padEnd(28)}${pct(s.recall)} ${ci(s.recallCi).padEnd(10)} ${pct(s.recallMutual)}   ${pct(s.precision)}   ${pct(s.ndcgAsReturned)}   ${pct(s.ceiling)} ${ci(s.ceilingCi).padEnd(10)}   ${num(s.returned)}     ${num(s.returnedWhenNone)}       ${pct(s.waitingWhenNone)}       ${pct(s.waitingDespiteMutual)}`,
  );
}

const out = fileURLToPath(new URL("./report.json", import.meta.url));
writeFileSync(out, `${JSON.stringify({ embedder: embedder.model, report }, null, 2)}\n`);
console.log(`\nWrote ${out}`);
