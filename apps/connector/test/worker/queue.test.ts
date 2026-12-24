import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import type { OutgoingEmail } from "../../src/email/templates";
import worker, { CRON } from "../../src/index";
import { signLink } from "../../src/links/tokens";
import type { Deps, Job } from "../../src/ports";
import { PermanentEmailError } from "../../src/providers/resend";
import { setRuntimeForTests } from "../../src/runtime";
// @ts-expect-error Vite raw import: the file's text, not parsed JSON.
import wranglerConfig from "../../wrangler.jsonc?raw";
import { send } from "./harness";

afterAll(() => setRuntimeForTests(null));

const SECRET = "test-link-secret-0123456789abcdef0123456789";
const alert = (to: string): Job => ({
  type: "email",
  email: { kind: "match_alert", userId: "u1", to, firstName: "Asha" },
});

/** Installs a runtime whose email sender behaves as told, and returns what it sent. */
function installSender(behaviour: (message: OutgoingEmail) => Promise<void>) {
  const sent: OutgoingEmail[] = [];
  const none = () => {
    throw new Error("not used");
  };
  setRuntimeForTests(() => ({
    fetch,
    now: () => new Date(),
    users: { upsertFromGoogle: none },
    toolDeps: none,
    systemDeps: none,
    linkSecret: null,
    limits: { user: async () => true, ip: async () => true },
    jobContext: () => ({
      deps: { now: () => new Date() } as Deps,
      sender: {
        async send(message) {
          await behaviour(message);
          sent.push(message);
        },
      },
      render: {
        baseUrl: "https://adjacent.test",
        productName: "Adjacent",
        sign: (payload) => signLink(SECRET, payload),
      },
    }),
  }));
  return sent;
}

type Outcome = { acked: boolean; retriedAfter: number | null };

function batchOf(jobs: Job[], attempts = 1) {
  const outcomes: Outcome[] = jobs.map(() => ({ acked: false, retriedAfter: null }));
  const messages = jobs.map((body, index) => ({
    id: `m${index}`,
    timestamp: new Date(),
    body,
    attempts,
    ack() {
      (outcomes[index] as Outcome).acked = true;
    },
    retry(options?: { delaySeconds?: number }) {
      (outcomes[index] as Outcome).retriedAfter = options?.delaySeconds ?? 0;
    },
  }));
  const batch = {
    queue: "adjacent-jobs-dev",
    messages,
    ackAll() {},
    retryAll() {},
  } as unknown as MessageBatch<Job>;
  return { batch, outcomes };
}

describe("queue consumer", () => {
  it("sends each email job and acknowledges it", async () => {
    const sent = installSender(async () => {});
    const { batch, outcomes } = batchOf([alert("a@example.test"), alert("b@example.test")]);
    await worker.queue(batch, env);
    expect(sent.map((m) => m.to)).toEqual(["a@example.test", "b@example.test"]);
    expect(outcomes).toEqual([
      { acked: true, retriedAfter: null },
      { acked: true, retriedAfter: null },
    ]);
  });

  it("retries a failed job with backoff without holding up the rest of the batch", async () => {
    installSender(async (message) => {
      if (message.to === "down@example.test") throw new Error("provider unavailable");
    });
    const { batch, outcomes } = batchOf([alert("down@example.test"), alert("ok@example.test")], 3);
    await worker.queue(batch, env);
    expect(outcomes).toEqual([
      { acked: false, retriedAfter: 240 },
      { acked: true, retriedAfter: null },
    ]);
  });

  it("acknowledges an email the provider will never accept, so it is not retried", async () => {
    installSender(async () => {
      throw new PermanentEmailError("invalid recipient");
    });
    const { batch, outcomes } = batchOf([alert("nobody@example.test")]);
    await worker.queue(batch, env);
    expect(outcomes).toEqual([{ acked: true, retriedAfter: null }]);
  });
});

describe("configuration", () => {
  it("handles exactly the cron expressions declared in wrangler.jsonc", async () => {
    const config = wranglerConfig;
    for (const expression of Object.values(CRON)) {
      expect(config.split(`"${expression}"`).length - 1, expression).toBe(3);
    }
  });

  it("serves no email-link pages until a signing secret is configured", async () => {
    setRuntimeForTests(null);
    expect((await send("/i/anything")).status).toBe(404);
    expect((await send("/u/anything", { method: "POST" })).status).toBe(404);
  });
});
