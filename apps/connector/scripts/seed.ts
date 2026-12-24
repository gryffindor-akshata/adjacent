/**
 * Adds demo founders to a database, so a reviewer or first user finds matches.
 *
 *   DATABASE_URL=…  EMBED_BASE_URL=…  EMBED_API_KEY=…  EMBED_MODEL=…  [EMBED_DIM=1024]
 *   [ANTHROPIC_API_KEY=…]  [SEED_INBOX=you@example.com]
 *   pnpm --filter @adjacent/connector seed            # create or refresh
 *   pnpm --filter @adjacent/connector seed -- --remove
 *
 * EMBED_MODEL must be the same model the Worker uses (EMBED_MODEL in
 * wrangler.jsonc), reached through an OpenAI-compatible endpoint.
 */
import { type Db, EMBED_DIM, schema } from "@adjacent/db";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createAnthropic } from "../src/providers/anthropic";
import { openAiCompatibleEmbedder } from "../src/providers/embedders";
import { removeDemo, seedDemo } from "./seed-core";

const env = process.env;
const need = (name: string): string => {
  const value = env[name];
  if (!value) {
    console.error(`Missing ${name}. See the comment at the top of scripts/seed.ts.`);
    process.exit(1);
  }
  return value;
};

const client = postgres(need("DATABASE_URL"), { max: 1 });
const db = drizzle(client, { schema }) as unknown as Db;

try {
  if (process.argv.includes("--remove")) {
    console.log(`Removed ${await removeDemo({ db })} demo founders.`);
  } else {
    const dim = Number(env.EMBED_DIM ?? EMBED_DIM);
    if (dim !== EMBED_DIM)
      throw new Error(`EMBED_DIM is ${dim} but the schema stores ${EMBED_DIM}-wide vectors.`);
    const reviewer = env.ANTHROPIC_API_KEY
      ? createAnthropic({
          apiKey: env.ANTHROPIC_API_KEY,
          model: env.LLM_MODEL ?? "claude-haiku-5-5",
          fetch,
          timeoutMs: 30_000,
        })
      : {
          async reviewCard(): Promise<never> {
            throw new Error("no reviewer");
          },
          async reviewNote(): Promise<never> {
            throw new Error("no reviewer");
          },
        };
    const result = await seedDemo(
      {
        db,
        reviewer,
        now: () => new Date(),
        embedder: openAiCompatibleEmbedder({
          baseUrl: need("EMBED_BASE_URL"),
          apiKey: need("EMBED_API_KEY"),
          model: need("EMBED_MODEL"),
          dim,
          fetch,
        }),
      },
      { inbox: env.SEED_INBOX },
    );
    console.log(`Demo founders: ${result.created} created, ${result.updated} refreshed.`);
    if (!env.SEED_INBOX)
      console.log("No SEED_INBOX set: emails to demo founders go to an undeliverable address.");
    if (!env.ANTHROPIC_API_KEY)
      console.log("No ANTHROPIC_API_KEY set: needs were embedded as written, without the rewrite.");
  }
} finally {
  await client.end();
}
