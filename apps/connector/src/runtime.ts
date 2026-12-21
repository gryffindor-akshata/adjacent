import { type Db, schema } from "@adjacent/db";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createUserStore, type UserStore } from "./core/users";
import { TemplateRanker } from "./matching/template-ranker";
import type { Deps, Embedder, Mailer, Moderator, Sessions } from "./ports";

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

// Placeholders until the milestones that add the real providers. They fail,
// rather than pretend: a card saved now is stored as `pending` and stays out
// of search, and nothing can be sent to another person.
const embedderNotReady: Embedder = {
  model: "none",
  dim: schema.EMBED_DIM,
  async embed() {
    throw new Error("embeddings are not configured (milestone 4)");
  },
};
const moderatorNotReady: Moderator = {
  async check() {
    throw new Error("moderation is not configured (milestone 6)");
  },
};
const mailerNotReady: Mailer = {
  async send(email) {
    // Unreachable while moderation is unavailable. No content in the log line.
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
  return {
    fetch: (input, init) => fetch(input, init),
    now,
    users: {
      upsertFromGoogle: (identity) => createUserStore(getDb(), now).upsertFromGoogle(identity),
    },
    toolDeps: () => ({
      db: getDb(),
      sessions: oauthSessions(env.OAUTH_PROVIDER),
      embedder: embedderNotReady,
      ranker: new TemplateRanker(),
      moderator: moderatorNotReady,
      mailer: mailerNotReady,
      now,
    }),
  };
}
