import { type Db, schema } from "@adjacent/db";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createUserStore, type UserStore } from "./core/users";
import type { JobContext } from "./jobs/handle";
import { signLink } from "./links/tokens";
import {
  DEFAULT_MATCHING,
  type Deps,
  type Embedder,
  type Job,
  type Jobs,
  type Judge,
  type Reviewer,
  type Sessions,
} from "./ports";
import { createAnthropic } from "./providers/anthropic";
import { workersAiEmbedder } from "./providers/embedders";
import { type EmailSender, resendSender } from "./providers/resend";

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
  /** Dependencies for work with no signed-in user: email links, queue jobs, scheduled runs. */
  systemDeps(): Deps;
  /** Everything a queue job needs beyond `systemDeps`. */
  jobContext(): JobContext;
  /** Signs email links. Null until LINK_SECRET is set, in which case link pages are off. */
  linkSecret: string | null;
  /** Each returns false when the caller should be told to slow down. */
  limits: { user(userId: string): Promise<boolean>; ip(address: string): Promise<boolean> };
};

export const PRODUCT_NAME = "Adjacent";

// Outside a fetch dispatched by OAuthProvider there is no env.OAUTH_PROVIDER.
// The entry point registers a way to build the same helpers from the options.
let oauthApi: ((env: Env) => OAuthHelpers) | null = null;
export function registerOAuthApi(factory: (env: Env) => OAuthHelpers): void {
  oauthApi = factory;
}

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
const senderNotReady: EmailSender = {
  async send() {
    // Thrown, not swallowed: the job is retried and then dead-lettered, which is visible.
    throw new Error("RESEND_API_KEY is not set");
  },
};

/** Jobs go to the queue. Without the binding they are logged and lost, which only happens in a misconfigured deploy. */
function queueJobs(env: Env): Jobs {
  return {
    async enqueue(job: Job) {
      if (env.JOBS) await env.JOBS.send(job);
      else
        console.error(
          JSON.stringify({ level: "error", message: "JOBS queue is not bound", type: job.type }),
        );
    },
  };
}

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
  const jobs = queueJobs(env);
  const deps = (): Deps => {
    const oauth = env.OAUTH_PROVIDER ?? oauthApi?.(env);
    if (!oauth) throw new Error("OAuth helpers are not available");
    return {
      db: getDb(),
      sessions: oauthSessions(oauth),
      embedder: env.AI
        ? workersAiEmbedder(env.AI, env.EMBED_MODEL, schema.EMBED_DIM)
        : embedderNotReady,
      reviewer: model,
      judge: model,
      matching: DEFAULT_MATCHING,
      // Email is a job like any other: sending happens in the queue consumer, with retries.
      mailer: { send: (email) => jobs.enqueue({ type: "email", email }) },
      jobs,
      now,
    };
  };
  return {
    fetch: outbound,
    now,
    users: {
      upsertFromGoogle: (identity) => createUserStore(getDb(), now).upsertFromGoogle(identity),
    },
    toolDeps: deps,
    systemDeps: deps,
    jobContext: () => ({
      deps: deps(),
      sender: env.RESEND_API_KEY
        ? resendSender({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM, fetch: outbound })
        : senderNotReady,
      render: {
        baseUrl: new URL(env.MCP_RESOURCE).origin,
        productName: PRODUCT_NAME,
        sign: (payload) => {
          if (!env.LINK_SECRET) throw new Error("LINK_SECRET is not set");
          return signLink(env.LINK_SECRET, payload);
        },
      },
    }),
    linkSecret: env.LINK_SECRET ?? null,
    limits: {
      // Without the bindings (local development) nothing is limited.
      user: async (userId) =>
        env.USER_LIMITER ? (await env.USER_LIMITER.limit({ key: userId })).success : true,
      ip: async (address) =>
        env.IP_LIMITER ? (await env.IP_LIMITER.limit({ key: address })).success : true,
    },
  };
}
