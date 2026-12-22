import { type Db, schema } from "@adjacent/db";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createUserStore, type UserStore } from "./core/users";
import {
  DEFAULT_MATCHING,
  type Deps,
  type Embedder,
  type Judge,
  type Mailer,
  type Reviewer,
  type Sessions,
} from "./ports";
import { createAnthropic } from "./providers/anthropic";
import { workersAiEmbedder } from "./providers/embedders";

/**
 * Everything the Worker reaches outside itself, gathered in one place so
 * tests can replace it. Production wiring lives in `productionRuntime`.
 */
export type Runtime = {
  fetch: typeof fetch;
  now(): Date;
  users: UserStore;
  /** Dependencies for one tool call made by `userId`. */
  toolDeps(userId: string): Deps;
};

let override: ((env: Env) => Runtime) | null = null;

/** Test hook. Pass null to restore production wiring. */
export function setRuntimeForTests(factory: ((env: Env) => Runtime) | null): void {
  override = factory;
}

export function getRuntime(env: Env): Runtime {
  return override ? override(env) : productionRuntime(env);
}

/**
 * One connection pool per request, through Hyperdrive, which keeps the real
 * pool warm at the edge. `fetch_types: false` skips a round trip we do not
 * need. The client is not closed explicitly: responses can still be streaming
 * when the handler returns, and Hyperdrive reclaims idle connections itself.
 *
 * NOT YET VERIFIED against a real Hyperdrive binding; see SETUP.md.
 */
function openDb(env: Env): Db {
  const client = postgres(env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false });
  return drizzle(client, { schema }) as unknown as Db;
}

export function oauthSessions(oauth: OAuthHelpers): Sessions {
  return {
    async revokeAll(userId) {
      let cursor: string | undefined;
      do {
        const page = await oauth.listUserGrants(userId, cursor ? { cursor } : {});
        for (const grant of page.items) await oauth.revokeGrant(grant.id, userId);
        cursor = page.cursor;
      } while (cursor);
    },
  };
}

// Used when a provider is not configured. They fail, rather than pretend:
// without embeddings or a review a card is stored as `pending` and stays out
// of search, without a review no note is sent to another person, and without
// a judge search falls back to the conservative vector threshold.
const embedderNotReady: Embedder = {
  model: "none",
  dim: schema.EMBED_DIM,
  async embed() {
    throw new Error("embeddings are not configured");
  },
};
const modelNotReady: Reviewer & Judge = {
  async reviewCard() {
    throw new Error("ANTHROPIC_API_KEY is not set");
  },
  async reviewNote() {
    throw new Error("ANTHROPIC_API_KEY is not set");
  },
  async grade() {
    throw new Error("ANTHROPIC_API_KEY is not set");
  },
};
const mailerNotReady: Mailer = {
  async send(email) {
    // Email delivery arrives in milestone 5. No content in the log line.
    console.error(
      JSON.stringify({ level: "error", message: "mail not configured", kind: email.kind }),
    );
  },
};

function productionRuntime(env: Env): Runtime {
  const now = () => new Date();
  // Opened lazily so requests that never touch the database do not connect.
  let db: Db | undefined;
  const getDb = () => {
    db ??= openDb(env);
    return db;
  };
  const outbound: typeof fetch = (input, init) => fetch(input, init);
  const model = env.ANTHROPIC_API_KEY
    ? createAnthropic({ apiKey: env.ANTHROPIC_API_KEY, model: env.LLM_MODEL, fetch: outbound })
    : modelNotReady;
  return {
    fetch: outbound,
    now,
    users: {
      upsertFromGoogle: (identity) => createUserStore(getDb(), now).upsertFromGoogle(identity),
    },
    toolDeps: () => ({
      db: getDb(),
      sessions: oauthSessions(env.OAUTH_PROVIDER),
      embedder: env.AI
        ? workersAiEmbedder(env.AI, env.EMBED_MODEL, schema.EMBED_DIM)
        : embedderNotReady,
      reviewer: model,
      judge: model,
      matching: DEFAULT_MATCHING,
      mailer: mailerNotReady,
      now,
    }),
  };
}
