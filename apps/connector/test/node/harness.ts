import { fileURLToPath } from "node:url";
import type { CardFields } from "@adjacent/db";
import { type Db, EMBED_DIM, schema, users } from "@adjacent/db";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { uuidv7 } from "../../src/ids";
import { createServer } from "../../src/mcp/server";
import {
  type CardReview,
  DEFAULT_MATCHING,
  type Deps,
  type Email,
  type Embedder,
  type Grade,
  type Job,
  type Judge,
  type Judgement,
  type MatchingConfig,
  type ModerationVerdict,
  type Reviewer,
} from "../../src/ports";

const MIGRATIONS = fileURLToPath(new URL("../../../../packages/db/migrations", import.meta.url));

const STOP_WORDS = new Set(
  "a an and are as at be building by for from i in into is it my of on or our people that the their to we who with exploring looking".split(
    " ",
  ),
);

/**
 * Deterministic bag-of-words embedder: texts that share words get similar
 * vectors. Good enough to exercise ranking and thresholds without a model.
 */
export class HashingEmbedder implements Embedder {
  readonly model = "test-hashing";
  readonly dim = EMBED_DIM;
  failing = false;
  /** Every text this embedder was asked to embed, in order. */
  seen: string[] = [];

  async embed(texts: string[]): Promise<number[][]> {
    if (this.failing) throw new Error("embedder down");
    this.seen.push(...texts);
    return texts.map((text) => {
      const v = new Array<number>(this.dim).fill(0);
      for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
        if (STOP_WORDS.has(word)) continue;
        let h = 2166136261;
        for (let i = 0; i < word.length; i++) h = Math.imul(h ^ word.charCodeAt(i), 16777619);
        const slot = (h >>> 0) % this.dim;
        v[slot] = (v[slot] ?? 0) + 1;
      }
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    });
  }
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot;
}

export class ScriptedReviewer implements Reviewer {
  verdict: ModerationVerdict = { allow: true };
  failing = false;
  /** What the "model" rewrites a need into. Null means no rewrite, so the raw need is embedded. */
  rewrite: (card: CardFields) => string | null = () => null;
  calls: string[] = [];

  async reviewCard(card: CardFields): Promise<CardReview> {
    this.calls.push("card");
    if (this.failing) throw new Error("reviewer down");
    return { verdict: this.verdict, counterpart: this.verdict.allow ? this.rewrite(card) : null };
  }

  async reviewNote(): Promise<ModerationVerdict> {
    this.calls.push("note");
    if (this.failing) throw new Error("reviewer down");
    return this.verdict;
  }
}

/**
 * Grades by word overlap, following the rubric mechanically: related topic
 * plus fit in both directions is 3, one direction 2, topic only 1, else 0.
 * Tests that care about a specific grade set `override`.
 */
export class OverlapJudge implements Judge {
  failing = false;
  override:
    | ((caller: CardFields, candidate: CardFields) => { grade: Grade; reason?: string } | null)
    | null = null;
  /** Card IDs graded, one array per call. */
  calls: string[][] = [];
  private readonly embedder = new HashingEmbedder();

  async grade(
    caller: CardFields,
    candidates: { cardId: string; card: CardFields }[],
  ): Promise<Judgement[]> {
    this.calls.push(candidates.map((c) => c.cardId));
    if (this.failing) throw new Error("judge down");
    const out: Judgement[] = [];
    for (const { cardId, card } of candidates) {
      const scripted = this.override?.(caller, card);
      if (scripted) {
        out.push({
          cardId,
          grade: scripted.grade,
          reason: scripted.reason ?? "You two have complementary strengths.",
        });
        continue;
      }
      const [ce, cl, co, de, dl, dof] = await this.embedder.embed([
        caller.exploring,
        caller.looking_for,
        caller.offering,
        card.exploring,
        card.looking_for,
        card.offering,
      ]);
      const topic = cosine(ce ?? [], de ?? []);
      const theyOffer = cosine(cl ?? [], dof ?? []) >= 0.3;
      const theyNeed = cosine(dl ?? [], co ?? []) >= 0.3;
      const grade: Grade =
        topic < 0.25 ? 0 : theyOffer && theyNeed ? 3 : theyOffer || theyNeed ? 2 : 1;
      out.push({ cardId, grade, reason: "You work on related problems and can help each other." });
    }
    return out;
  }
}

export type World = Awaited<ReturnType<typeof createWorld>>;

/** One in-process Postgres with the real migrations applied, plus fakes for every outbound port. */
export async function createWorld() {
  const pg = new PGlite({ extensions: { vector } });
  const db = drizzle(pg, { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS });

  let now = new Date("2027-01-10T12:00:00Z");
  const outbox: Email[] = [];
  const revoked: string[] = [];
  const queue: Job[] = [];
  const embedder = new HashingEmbedder();
  const reviewer = new ScriptedReviewer();
  const judge = new OverlapJudge();
  const matching: MatchingConfig = { ...DEFAULT_MATCHING };
  const flags = { mailFails: false };

  const deps: Deps = {
    db: db as unknown as Db,
    sessions: {
      async revokeAll(userId) {
        revoked.push(userId);
      },
    },
    embedder,
    reviewer,
    judge,
    matching,
    mailer: {
      async send(email) {
        if (flags.mailFails) throw new Error("secret smtp password hunter2");
        outbox.push(email);
      },
    },
    jobs: {
      async enqueue(job) {
        queue.push(job);
      },
    },
    now: () => new Date(now),
  };

  return {
    db,
    deps,
    outbox,
    revoked,
    /** Jobs enqueued through `deps.jobs` (not emails sent through `deps.mailer`). */
    queue,
    embedder,
    reviewer,
    judge,
    matching,
    flags,
    advance(days: number) {
      now = new Date(now.getTime() + days * 86_400_000);
    },
    async reset() {
      await db.execute(
        sql`truncate users, cards, impressions, intros, blocks, reports, rerank_cache, events restart identity cascade`,
      );
      outbox.length = 0;
      revoked.length = 0;
      queue.length = 0;
      embedder.failing = false;
      embedder.seen.length = 0;
      reviewer.failing = false;
      reviewer.verdict = { allow: true };
      reviewer.rewrite = () => null;
      reviewer.calls.length = 0;
      judge.failing = false;
      judge.override = null;
      judge.calls.length = 0;
      Object.assign(matching, DEFAULT_MATCHING);
      flags.mailFails = false;
      now = new Date("2027-01-10T12:00:00Z");
    },
    /** Inserts a user row (sign-in does this from milestone 3) and connects an MCP client as them. */
    async user(firstName: string) {
      const id = uuidv7();
      const email = `${firstName.toLowerCase()}@example.test`;
      await db.insert(users).values({
        id,
        googleSub: `sub-${id}`,
        email,
        firstName,
        fullName: `${firstName} Example`,
      });
      const server = createServer({ deps, userId: () => id });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test", version: "0.0.0" });
      await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
      return new TestUser(id, email, firstName, client);
    },
    async close() {
      await pg.close();
    },
  };
}

export type ToolReply<T> = {
  ok: boolean;
  data: T;
  error?: {
    code: string;
    message: string;
    retry_after_seconds?: number;
    fields?: Record<string, string>;
  };
  text: string;
};

export class TestUser {
  constructor(
    readonly id: string,
    readonly email: string,
    readonly firstName: string,
    readonly client: Client,
  ) {}

  async call<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolReply<T>> {
    const result = await this.client.callTool({ name, arguments: args });
    const structured = (result.structuredContent ?? {}) as Record<string, unknown>;
    const text = ((result.content ?? []) as { type: string; text?: string }[])
      .map((block) => block.text ?? "")
      .join("\n");
    return {
      ok: result.isError !== true,
      data: structured as T,
      error: structured.error as ToolReply<T>["error"],
      text,
    };
  }

  saveCard(card: { exploring: string; looking_for: string; offering: string }) {
    return this.call<{ status: string; version: number; expires_at: string }>("save_card", card);
  }

  findMatches(focus?: string) {
    return this.call<{
      matches: {
        match_id: string;
        first_name: string;
        card: Record<string, string>;
        reason: string;
      }[];
      notify_when_available: boolean;
    }>("find_matches", focus === undefined ? {} : { focus });
  }
}

/** Cards about the same problem with complementary needs, and one about something else. */
export const CARDS = {
  healthA: {
    exploring:
      "Helping immigrants navigate the US healthcare system and insurance for the first time",
    looking_for: "A technical cofounder with machine learning and backend engineering experience",
    offering: "Product design and healthcare operations experience from a hospital network",
  },
  healthB: {
    exploring: "A guide that helps immigrants navigate US healthcare and insurance plans",
    looking_for: "A cofounder with product design and healthcare operations experience",
    offering: "Machine learning and backend engineering experience from a large technology company",
  },
  healthC: {
    exploring: "Tools that help new immigrants understand US healthcare insurance and find doctors",
    looking_for: "Someone with healthcare operations experience and product design skills",
    offering: "Backend engineering and machine learning experience plus early users",
  },
  robots: {
    exploring: "Low cost robotic arms for small furniture workshops and carpentry studios",
    looking_for: "A mechanical engineer who has shipped motor controllers at volume",
    offering: "Supply chain contacts in Shenzhen and firmware development skills",
  },
} as const;
