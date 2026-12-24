/**
 * Offline evaluation of the matching pipeline.
 *
 *   pnpm --filter @adjacent/connector eval
 *
 * Runs the real save and search code paths against an in-process Postgres for
 * each configuration and reports ranking metrics against the labels in
 * ./cards.ts. Providers are chosen by environment variables:
 *
 *   EMBED_BASE_URL, EMBED_API_KEY, EMBED_MODEL, EMBED_DIM   any OpenAI-compatible embeddings endpoint
 *   EMBED_REQUEST_DIMENSIONS=1                              ask the model for EMBED_DIM-wide vectors
 *   ANTHROPIC_API_KEY, LLM_MODEL                            enables the need rewrite and the judge
 *
 * With none set it uses a word-overlap embedder and no model. That checks the
 * plumbing and nothing else: do not read model quality into those numbers.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Db, EMBED_DIM, rerankCache, schema, users } from "@adjacent/db";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { saveCard } from "../src/core/cards";
import { findMatches } from "../src/core/matches";
import { uuidv7 } from "../src/ids";
import { retrieveCandidates } from "../src/matching/retrieve";
import {
  DEFAULT_MATCHING,
  type Deps,
  type Embedder,
  type Judge,
  type MatchingConfig,
  type Reviewer,
} from "../src/ports";
import { createAnthropic } from "../src/providers/anthropic";
import { openAiCompatibleEmbedder } from "../src/providers/embedders";
import { HashingEmbedder } from "../test/node/harness";
import { EVAL_CARDS, type EvalCard, label } from "./cards";

const MIGRATIONS = fileURLToPath(new URL("../../../packages/db/migrations", import.meta.url));
const env = process.env;

type Variant = {
  name: string;
  matching: Partial<MatchingConfig>;
  rewrite: boolean;
  judge: boolean;
};

const llm = env.ANTHROPIC_API_KEY
  ? createAnthropic({
      apiKey: env.ANTHROPIC_API_KEY,
      model: env.LLM_MODEL ?? "claude-haiku-5-5",
      fetch,
      timeoutMs: 60_000,
    })
  : null;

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
  {
    name: "weighted sum (original)",
    matching: { strategy: "weighted", pool: 15 },
    rewrite: false,
    judge: false,
  },
  { name: "fused, dense only", matching: { lexical: false }, rewrite: false, judge: false },
  { name: "fused + lexical", matching: {}, rewrite: false, judge: false },
  ...(llm
    ? [
        { name: "fused + lexical + rewrite", matching: {}, rewrite: true, judge: false },
        { name: "fused + lexical + judge", matching: {}, rewrite: false, judge: true },
        { name: "fused + lexical + rewrite + judge", matching: {}, rewrite: true, judge: true },
        {
          name: "weighted sum + judge",
          matching: { strategy: "weighted" as const, pool: 15 },
          rewrite: false,
          judge: true,
        },
      ]
    : []),
];

const unavailable = async (): Promise<never> => {
  throw new Error("not used in this variant");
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

  const reviewer: Reviewer = {
    async reviewCard(card) {
      if (variant.rewrite && llm) return llm.reviewCard(card);
      return { verdict: { allow: true }, counterpart: null };
    },
    reviewNote: unavailable,
  };
  const judge: Judge = variant.judge && llm ? llm : { grade: unavailable };

  const deps: Deps = {
    db: db as unknown as Db,
    sessions: { revokeAll: unavailable },
    embedder,
    reviewer,
    judge,
    matching: { ...DEFAULT_MATCHING, ...variant.matching },
    mailer: { send: unavailable },
    jobs: { async enqueue() {} },
    now: () => new Date("2027-01-10T12:00:00Z"),
  };

  const userOf = new Map<string, string>();
  const cardOfUser = new Map<string, EvalCard>();
  for (const entry of EVAL_CARDS) {
    const id = uuidv7();
    await db.insert(users).values({
      id,
      googleSub: entry.id,
      email: `${entry.id.replace(/[^a-z0-9]/gi, ".")}@eval.test`,
      // Names carry no signal: the judge never sees them.
      firstName: "Founder",
      fullName: "Founder",
    });
    const saved = await saveCard(deps, id, entry.card);
    if (saved.status !== "active")
      throw new Error(`card ${entry.id} did not become active (${saved.status})`);
    userOf.set(entry.id, id);
    cardOfUser.set(id, entry);
  }
  return { pg, db, deps, userOf, cardOfUser };
}

const gain = (grade: number) => 2 ** grade - 1;

function dcg(grades: number[]): number {
  return grades.reduce((sum, grade, index) => sum + gain(grade) / Math.log2(index + 2), 0);
}

type QueryResult = {
  id: string;
  shown: number[];
  ideal: number[];
  relevantTotal: number;
  mutualTotal: number;
  pooledRelevant: number;
  pooledMutual: number;
};

async function evaluate(variant: Variant) {
  const world = await buildWorld(variant);
  const results: QueryResult[] = [];
  for (const query of EVAL_CARDS) {
    const userId = world.userOf.get(query.id) as string;
    const others = EVAL_CARDS.filter((c) => c.id !== query.id);
    const grades = others.map((c) => label(query, c));

    // Retrieval on its own: what reaches the judge, whatever the judge then does.
    const pool = await retrieveCandidates(world.deps, userId, null);
    const pooled = pool.map((c) => label(query, world.cardOfUser.get(c.userId) as EvalCard));

    // The whole pipeline, as a user would see it.
    const found = await findMatches(world.deps, userId, {});
    const byText = new Map(others.map((c) => [c.card.exploring + c.card.offering, c]));
    const shown = found.matches.map((m) =>
      label(query, byText.get(m.card.exploring + m.card.offering) as EvalCard),
    );

    results.push({
      id: query.id,
      shown,
      ideal: [...grades].sort((a, b) => b - a).slice(0, DEFAULT_MATCHING.maxMatches),
      relevantTotal: grades.filter((g) => g >= 2).length,
      mutualTotal: grades.filter((g) => g === 3).length,
      pooledRelevant: pooled.filter((g) => g >= 2).length,
      pooledMutual: pooled.filter((g) => g === 3).length,
    });
  }

  // How often the judge agreed with the labels, over every pair it graded.
  let agreement: { pairs: number; exact: number; show: number } | null = null;
  if (variant.judge) {
    const cardIdToEval = new Map<string, EvalCard>();
    const rows = await world.db
      .select({ id: schema.cards.id, userId: schema.cards.userId })
      .from(schema.cards);
    for (const row of rows) cardIdToEval.set(row.id, world.cardOfUser.get(row.userId) as EvalCard);
    const verdicts = await world.db.select().from(rerankCache);
    let exact = 0;
    let show = 0;
    for (const verdict of verdicts) {
      const truth = label(
        cardIdToEval.get(verdict.cardA) as EvalCard,
        cardIdToEval.get(verdict.cardB) as EvalCard,
      );
      if (truth === verdict.score) exact++;
      if (truth >= 2 === verdict.score >= 2) show++;
    }
    agreement = {
      pairs: verdicts.length,
      exact: exact / verdicts.length,
      show: show / verdicts.length,
    };
  }
  await world.pg.close();
  return { results, agreement };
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
  const answerable = results.filter((r) => r.relevantTotal > 0);
  const unanswerable = results.filter((r) => r.relevantTotal === 0);
  const withResults = answerable.filter((r) => r.shown.length > 0);

  const precision = withResults.map((r) => r.shown.filter((g) => g >= 2).length / r.shown.length);
  const ndcg = answerable.map((r) => dcg(r.shown) / dcg(r.ideal));
  return {
    queries: results.length,
    answerable: answerable.length,
    // Of the results shown, how many were worth showing.
    precisionAt5: mean(precision),
    precisionCi: bootstrap(precision),
    // Ordering quality with graded gains, over queries that have something to find. Empty results score 0.
    ndcgAt5: mean(ndcg),
    ndcgCi: bootstrap(ndcg),
    // Queries with something to find where at least one good result was shown.
    coverage: mean(answerable.map((r) => (r.shown.some((g) => g >= 2) ? 1 : 0))),
    // Queries with nothing to find where nothing was shown.
    emptyAccuracy: mean(unanswerable.map((r) => (r.shown.length === 0 ? 1 : 0))),
    // Share of the good candidates that reached the judge's pool.
    poolRecall: mean(answerable.map((r) => r.pooledRelevant / r.relevantTotal)),
    poolRecallMutual: mean(
      results.filter((r) => r.mutualTotal > 0).map((r) => r.pooledMutual / r.mutualTotal),
    ),
  };
}

const pct = (value: number) =>
  Number.isNaN(value) ? "  n/a" : `${(value * 100).toFixed(0).padStart(4)}%`;
const ci = ([low, high]: [number, number]) => `${pct(low).trim()}-${pct(high).trim()}`;

const report: Record<string, unknown>[] = [];
console.log(
  `Embedder: ${embedder.model} (${embedder.dim} dims)   Model: ${llm ? (env.LLM_MODEL ?? "claude-haiku-5-5") : "none"}`,
);
console.log(`Cards: ${EVAL_CARDS.length}, each used once as the query.\n`);
console.log(
  `${"configuration".padEnd(36)} P@5   (95% CI)   nDCG@5 (95% CI)   cover empty  pool  pool(3)  judge=label`,
);
for (const variant of VARIANTS) {
  const { results, agreement } = await evaluate(variant);
  const s = summarise(results);
  report.push({ variant: variant.name, ...s, judgeAgreement: agreement });
  console.log(
    `${variant.name.padEnd(36)}${pct(s.precisionAt5)} ${ci(s.precisionCi).padEnd(10)} ${pct(s.ndcgAt5)} ${ci(s.ndcgCi).padEnd(10)} ${pct(s.coverage)} ${pct(s.emptyAccuracy)} ${pct(s.poolRecall)} ${pct(s.poolRecallMutual)}    ${agreement ? `${pct(agreement.show).trim()} show / ${pct(agreement.exact).trim()} exact (${agreement.pairs})` : "-"}`,
  );
}

const out = fileURLToPath(new URL("./report.json", import.meta.url));
writeFileSync(
  out,
  `${JSON.stringify({ embedder: embedder.model, llm: llm ? (env.LLM_MODEL ?? "claude-haiku-5-5") : null, report }, null, 2)}\n`,
);
console.log(`\nWrote ${out}`);
