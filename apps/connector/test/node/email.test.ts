import { cards, impressions, intros, users } from "@adjacent/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  expireStale,
  finishPendingCard,
  notifyWaiting,
  purge,
  sendDigests,
  sendFeedbackRequests,
} from "../../src/core/background";
import { type OutgoingEmail, type RenderContext, renderEmail } from "../../src/email/templates";
import { handleJob, retryDelay } from "../../src/jobs/handle";
import { handleLinks } from "../../src/links/pages";
import { type LinkPayload, signLink, verifyLink } from "../../src/links/tokens";
import type { Email } from "../../src/ports";
import { PermanentEmailError, resendSender } from "../../src/providers/resend";
import { CARDS, createWorld, type TestUser } from "./harness";

const world = await createWorld();
afterAll(() => world.close());
beforeEach(() => world.reset());

const SECRET = "test-link-secret-0123456789abcdef0123456789";
const BASE = "https://adjacent.test";
const NOTE =
  "I am working on the same problem from the design side and would love to compare notes.";

const renderCtx = (): RenderContext => ({
  baseUrl: BASE,
  productName: "Adjacent",
  now: world.deps.now(),
  sign: (payload) => signLink(SECRET, payload),
});
const render = (email: Email) => renderEmail(email, renderCtx());
const linkCtx = () => ({ deps: world.deps, secret: SECRET });
const open = (url: string, method = "GET") => handleLinks(new Request(url, { method }), linkCtx());
const urlsIn = (message: OutgoingEmail, kind: "i" | "f" | "u") =>
  [...message.text.matchAll(new RegExp(`${BASE}/${kind}/[\\w.-]+`, "g"))].map((m) => m[0]);

async function pair() {
  const asha = await world.user("Asha");
  const ben = await world.user("Ben");
  await asha.saveCard(CARDS.healthA);
  await ben.saveCard(CARDS.healthB);
  const matchId = (await asha.findMatches()).data.matches[0]?.match_id ?? "";
  return { asha, ben, matchId };
}

/** Asha has asked Ben for an introduction; returns the rendered request email and its links. */
async function requested() {
  const people = await pair();
  const reply = await people.asha.call<{ intro_id: string }>("request_intro", {
    match_id: people.matchId,
    note: NOTE,
  });
  const [message] = await render(world.outbox[0] as Email);
  const [accept = "", decline = ""] = urlsIn(message as OutgoingEmail, "i");
  return {
    ...people,
    introId: reply.data.intro_id,
    message: message as OutgoingEmail,
    accept,
    decline,
  };
}

const introRow = async () => (await world.db.select().from(intros))[0];

describe("link tokens", () => {
  const payload: LinkPayload = {
    k: "intro",
    id: "intro-1",
    a: "accept",
    n: "nonce",
    e: 2_000_000_000,
  };
  const now = new Date("2027-01-10T12:00:00Z");

  it("round-trips a payload", async () => {
    expect(await verifyLink(SECRET, await signLink(SECRET, payload), now)).toEqual(payload);
  });

  it("rejects a changed payload, a changed signature, another secret, and junk", async () => {
    const token = await signLink(SECRET, payload);
    const [body = "", signature = ""] = token.split(".");
    const forgedBody = btoa(JSON.stringify({ ...payload, a: "decline" })).replace(/=+$/, "");
    expect(await verifyLink(SECRET, `${forgedBody}.${signature}`, now)).toBeNull();
    expect(await verifyLink(SECRET, `${body}.${signature.slice(0, -2)}AA`, now)).toBeNull();
    expect(await verifyLink("another-secret-0123456789abcdef0123456789", token, now)).toBeNull();
    for (const junk of ["", ".", "a.b.c", "not a token", `${body}.`, "x".repeat(2000)]) {
      expect(await verifyLink(SECRET, junk, now)).toBeNull();
    }
  });

  it("rejects an expired token", async () => {
    const token = await signLink(SECRET, { ...payload, e: Math.floor(now.getTime() / 1000) - 1 });
    expect(await verifyLink(SECRET, token, now)).toBeNull();
  });

  it("refuses to sign with a short secret", async () => {
    await expect(signLink("short", payload)).rejects.toThrow(/32 characters/);
  });
});

describe("email templates", () => {
  const card = CARDS.healthA;

  it("intro request: goes to the recipient with the note, the card and two signed links, and no requester contact", async () => {
    const { message, accept, decline, asha, ben } = await requested();
    expect(message.to).toBe(ben.email);
    expect(message.subject).toBe("Asha would like an introduction");
    expect(message.text).toContain(NOTE);
    expect(message.text).toContain(card.exploring);
    expect(message.text).not.toContain(asha.email);
    expect(message.text).not.toContain("Asha Example");
    expect(message.replyTo).toBeUndefined();

    const now = world.deps.now();
    expect(await verifyLink(SECRET, accept.split("/i/")[1] ?? "", now)).toMatchObject({
      k: "intro",
      a: "accept",
    });
    expect(await verifyLink(SECRET, decline.split("/i/")[1] ?? "", now)).toMatchObject({
      k: "intro",
      a: "decline",
    });
  });

  it("escapes user text in the HTML part and keeps line breaks out of the subject", async () => {
    const [message] = await render({
      kind: "intro_request",
      introId: "0199-test",
      to: "ben@example.test",
      recipientFirstName: "Ben",
      requesterFirstName: "Eve\r\nBcc: victim@example.test",
      requesterCard: {
        ...card,
        offering: 'Ten years of <img src=x onerror="alert(1)"> experience',
      },
      note: "<script>alert('hi')</script> and a perfectly ordinary sentence",
      linkNonce: "nonce",
      expiresAt: "2027-01-24T12:00:00.000Z",
    });
    expect(message?.html).not.toContain("<script>");
    expect(message?.html).not.toContain("<img");
    expect(message?.html).toContain("&#60;script&#62;");
    expect(message?.subject).not.toMatch(/[\r\n]/);
  });

  it("introduction: one email each, naming the other person and replying to them", async () => {
    const messages = await render({
      kind: "introduction",
      introId: "intro-9",
      requester: { fullName: "Asha Rao", email: "asha@example.test", card: CARDS.healthA },
      recipient: { fullName: "Ben Okoro", email: "ben@example.test", card: CARDS.healthB },
      note: NOTE,
    });
    expect(messages).toHaveLength(2);
    const [toAsha, toBen] = messages;
    expect(toAsha).toMatchObject({ to: "asha@example.test", replyTo: "ben@example.test" });
    expect(toBen).toMatchObject({ to: "ben@example.test", replyTo: "asha@example.test" });
    expect(toAsha?.text).toContain("Ben Okoro accepted your introduction request");
    expect(toAsha?.text).toContain(CARDS.healthB.offering);
    expect(toBen?.text).toContain("You accepted an introduction to Asha Rao");
    expect(toAsha?.idempotencyKey).not.toBe(toBen?.idempotencyKey);
  });

  it("alert and digest: carry one-click unsubscribe headers and no card text", async () => {
    const [alert] = await render({
      kind: "match_alert",
      userId: "user-1",
      to: "a@example.test",
      firstName: "Asha",
    });
    const [digest] = await render({
      kind: "digest",
      userId: "user-1",
      to: "a@example.test",
      firstName: "Asha",
      pendingRequests: 2,
      cardExpiresOn: "2027-01-15",
    });
    for (const [message, type] of [
      [alert, "alerts"],
      [digest, "digest"],
    ] as const) {
      const [url = ""] = urlsIn(message as OutgoingEmail, "u");
      expect(message?.headers).toEqual({
        "List-Unsubscribe": `<${url}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      });
      expect(await verifyLink(SECRET, url.split("/u/")[1] ?? "", world.deps.now())).toMatchObject({
        k: "unsub",
        u: "user-1",
        t: type,
      });
    }
    expect(digest?.text).toContain("2 introduction requests waiting");
    expect(digest?.text).toContain("expires on 2027-01-15");
  });

  it("feedback: a yes link and a no link for that person and that intro", async () => {
    const [message] = await render({
      kind: "feedback",
      introId: "intro-9",
      userId: "user-1",
      to: "a@example.test",
      firstName: "Asha",
      otherFirstName: "Ben",
    });
    const [yes = "", no = ""] = urlsIn(message as OutgoingEmail, "f");
    const read = (url: string) => verifyLink(SECRET, url.split("/f/")[1] ?? "", world.deps.now());
    expect(await read(yes)).toMatchObject({ k: "feedback", id: "intro-9", u: "user-1", v: 1 });
    expect(await read(no)).toMatchObject({ k: "feedback", id: "intro-9", u: "user-1", v: 0 });
  });
});

describe("delivery", () => {
  const message: OutgoingEmail = {
    to: "ben@example.test",
    subject: "Hello",
    text: "text",
    html: "<p>html</p>",
    replyTo: "asha@example.test",
    headers: { "List-Unsubscribe": "<https://x.test/u/1>" },
    idempotencyKey: "intro-request:1",
  };

  it("posts the message with auth, an idempotency key and the reply-to", async () => {
    const sent: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    const sender = resendSender({
      apiKey: "re_test",
      from: "Adjacent <intros@adjacent.test>",
      fetch: async (input, init) => {
        sent.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)),
        });
        return Response.json({ id: "email-1" });
      },
    });
    await sender.send(message);
    expect(sent[0]?.url).toBe("https://api.resend.com/emails");
    expect(sent[0]?.headers.get("authorization")).toBe("Bearer re_test");
    expect(sent[0]?.headers.get("idempotency-key")).toBe("intro-request:1");
    expect(sent[0]?.body).toEqual({
      from: "Adjacent <intros@adjacent.test>",
      to: ["ben@example.test"],
      subject: "Hello",
      text: "text",
      html: "<p>html</p>",
      reply_to: "asha@example.test",
      headers: { "List-Unsubscribe": "<https://x.test/u/1>" },
    });
  });

  it("treats rate limits and server errors as retryable and a rejected message as permanent", async () => {
    const withStatus = (status: number) =>
      resendSender({
        apiKey: "k",
        from: "f",
        fetch: async () => new Response("no", { status }),
      }).send(message);
    for (const status of [429, 500, 503]) {
      const error = await withStatus(status).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(PermanentEmailError);
    }
    for (const status of [400, 403, 422]) {
      await expect(withStatus(status)).rejects.toBeInstanceOf(PermanentEmailError);
    }
  });
});

describe("job handling", () => {
  const job = {
    type: "email" as const,
    email: { kind: "match_alert" as const, userId: "u", to: "a@example.test", firstName: "A" },
  };
  const context = (send: (message: OutgoingEmail) => Promise<void>) => ({
    deps: world.deps,
    sender: { send },
    render: {
      baseUrl: BASE,
      productName: "Adjacent",
      sign: (payload: LinkPayload) => signLink(SECRET, payload),
    },
  });

  it("renders and sends an email job", async () => {
    const sent: OutgoingEmail[] = [];
    expect(
      await handleJob(
        job,
        context(async (m) => void sent.push(m)),
      ),
    ).toBe("done");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toBe("You have a new match");
  });

  it("acknowledges a permanently rejected email and rethrows a transient failure", async () => {
    const rejected = context(async () => {
      throw new PermanentEmailError("bad address");
    });
    expect(await handleJob(job, rejected)).toBe("done");

    const down = context(async () => {
      throw new Error("503");
    });
    await expect(handleJob(job, down)).rejects.toThrow("503");
  });

  it("backs off between attempts up to fifteen minutes", () => {
    expect([1, 2, 3, 4, 5, 6].map(retryDelay)).toEqual([60, 120, 240, 480, 900, 900]);
  });
});

describe("introduction links", () => {
  it("GET shows a confirmation page and changes nothing", async () => {
    const { accept, decline } = await requested();
    for (const url of [accept, decline, accept]) {
      const response = await open(url);
      expect(response?.status).toBe(200);
      expect(response?.headers.get("cache-control")).toBe("no-store");
      expect(response?.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      const html = (await response?.text()) ?? "";
      expect(html).toContain("Asha");
      expect(html).toContain(NOTE);
      expect(html).toContain('<form method="post">');
    }
    expect((await introRow())?.status).toBe("pending");
    expect(world.outbox).toHaveLength(1);
  });

  it("POST accepts once: shares contact details, emails both, and cannot be replayed", async () => {
    const { accept, decline, asha } = await requested();
    const response = await open(accept, "POST");
    const html = (await response?.text()) ?? "";
    expect(html).toContain("You are introduced");
    expect(html).toContain(asha.email);
    expect((await introRow())?.status).toBe("accepted");
    expect(world.outbox.map((e) => e.kind)).toEqual(["intro_request", "introduction"]);

    expect(await (await open(accept, "POST"))?.text()).toContain("already accepted");
    expect(await (await open(decline, "POST"))?.text()).toContain("already accepted");
    expect(await (await open(decline))?.text()).toContain("already accepted");
    expect(world.outbox).toHaveLength(2);
  });

  it("POST declines without sharing anything", async () => {
    const { decline, asha } = await requested();
    const html = (await (await open(decline, "POST"))?.text()) ?? "";
    expect(html).toContain("Declined");
    expect(html).not.toContain(asha.email);
    expect((await introRow())?.status).toBe("declined");
    expect(world.outbox).toHaveLength(1);
  });

  it("refuses a tampered token, a token used on the wrong kind of page, and an expired request", async () => {
    const { accept } = await requested();
    const token = accept.split("/i/")[1] ?? "";

    expect((await open(`${BASE}/i/${token.slice(0, -3)}abc`, "POST"))?.status).toBe(400);
    expect((await open(`${BASE}/f/${token}`, "POST"))?.status).toBe(400);
    expect((await open(`${BASE}/u/${token}`, "POST"))?.status).toBe(400);
    expect((await introRow())?.status).toBe("pending");

    world.advance(15);
    expect((await open(accept, "POST"))?.status).toBe(400);
    expect((await introRow())?.status).toBe("pending");
  });

  it("refuses a correctly signed link whose nonce does not belong to the request", async () => {
    await requested();
    const intro = await introRow();
    const forged = await signLink(SECRET, {
      k: "intro",
      id: intro?.id ?? "",
      a: "accept",
      n: "guessed-nonce",
      e: 2_000_000_000,
    });
    expect((await open(`${BASE}/i/${forged}`))?.status).toBe(400);
    expect((await open(`${BASE}/i/${forged}`, "POST"))?.status).toBe(400);
    expect((await introRow())?.status).toBe("pending");
  });

  it("ignores other paths and refuses other methods", async () => {
    expect(await open(`${BASE}/healthz`)).toBeNull();
    expect(await open(`${BASE}/i/a/b`)).toBeNull();
    expect((await open(`${BASE}/i/whatever`, "DELETE"))?.status).toBe(405);
  });
});

describe("feedback and unsubscribe links", () => {
  async function accepted() {
    const flow = await requested();
    await open(flow.accept, "POST");
    const intro = await introRow();
    const link = (user: TestUser, v: 0 | 1) =>
      signLink(SECRET, {
        k: "feedback",
        id: intro?.id ?? "",
        u: user.id,
        v,
        e: 2_000_000_000,
      }).then((t) => `${BASE}/f/${t}`);
    return { ...flow, link };
  }

  it("records each person's answer once, on POST only", async () => {
    const { asha, ben, link } = await accepted();
    await open(await link(ben, 1));
    expect((await introRow())?.feedbackUseful).toBeNull();

    expect(await (await open(await link(ben, 1), "POST"))?.text()).toContain(
      "Your answer was recorded",
    );
    expect(await (await open(await link(ben, 0), "POST"))?.text()).toContain("already recorded");
    await open(await link(asha, 0), "POST");
    expect(await introRow()).toMatchObject({
      feedbackUseful: true,
      feedbackRequesterUseful: false,
    });
  });

  it("refuses feedback from someone who was not part of the introduction", async () => {
    const { link } = await accepted();
    const eve = await world.user("Eve");
    expect((await open(await link(eve, 1), "POST"))?.status).toBe(400);
  });

  it("unsubscribes by POST, including the one-click POST mail clients send, and not by GET", async () => {
    const asha = await world.user("Asha");
    const url = `${BASE}/u/${await signLink(SECRET, { k: "unsub", u: asha.id, t: "digest", e: 2_000_000_000 })}`;
    await open(url);
    const optedOut = async () =>
      (await world.db.select().from(users).where(eq(users.id, asha.id)))[0];
    expect((await optedOut())?.digestOptOut).toBe(false);
    expect((await open(url, "POST"))?.status).toBe(200);
    expect(await optedOut()).toMatchObject({ digestOptOut: true, alertsOptOut: false });
  });
});

describe("scheduled work", () => {
  it("expires cards and requests whose date has passed", async () => {
    const { asha, ben, matchId } = await pair();
    await asha.call("request_intro", { match_id: matchId, note: NOTE });
    world.advance(15);
    expect(await expireStale(world.deps)).toEqual({ cards: 0, intros: 1 });
    expect((await introRow())?.status).toBe("expired");

    world.advance(20);
    expect(await expireStale(world.deps)).toEqual({ cards: 2, intros: 0 });
    const [card] = await world.db.select().from(cards).where(eq(cards.userId, ben.id));
    expect(card?.status).toBe("expired");
    // Renewing brings an expired card back.
    expect(
      (await ben.call<{ status: string }>("set_card_status", { action: "renew" })).data.status,
    ).toBe("active");
  });

  it("purges by the retention policy and no sooner", async () => {
    const { asha, matchId } = await pair();
    await asha.call("request_intro", { match_id: matchId, note: NOTE });
    world.advance(31);
    await expireStale(world.deps);
    await purge(world.deps);
    expect(await world.db.select().from(impressions)).toHaveLength(0);
    expect(await world.db.select().from(cards)).toHaveLength(2);
    expect(await world.db.select().from(intros)).toHaveLength(1);

    world.advance(91);
    await purge(world.deps);
    expect(await world.db.select().from(cards)).toHaveLength(0);
    expect(await world.db.select().from(users)).toHaveLength(2);

    world.advance(300);
    await purge(world.deps);
    expect(await world.db.select().from(intros)).toHaveLength(0);
  });

  it("asks both people for feedback once, a week after an introduction", async () => {
    const { accept } = await requested();
    await open(accept, "POST");

    world.advance(3);
    expect(await sendFeedbackRequests(world.deps)).toBe(0);
    world.advance(5);
    expect(await sendFeedbackRequests(world.deps)).toBe(2);
    const emails = world.queue.flatMap((job) =>
      job.type === "email" && job.email.kind === "feedback" ? [job.email] : [],
    );
    expect(emails.map((e) => `${e.firstName}>${e.otherFirstName}`).sort()).toEqual([
      "Asha>Ben",
      "Ben>Asha",
    ]);
    expect(await sendFeedbackRequests(world.deps)).toBe(0);
  });

  it("sends a digest only to people with something waiting, at most weekly, respecting opt-out", async () => {
    const { asha, ben, matchId } = await pair();
    const idle = await world.user("Idle");
    await idle.saveCard(CARDS.robots);
    await asha.call("request_intro", { match_id: matchId, note: NOTE });
    world.queue.length = 0;

    expect(await sendDigests(world.deps)).toBe(1);
    expect(world.queue).toEqual([
      {
        type: "email",
        email: {
          kind: "digest",
          userId: ben.id,
          to: ben.email,
          firstName: "Ben",
          pendingRequests: 1,
          cardExpiresOn: null,
        },
      },
    ]);
    expect(await sendDigests(world.deps)).toBe(0);

    // A week later, cards are within a week of expiring: everyone with a card qualifies again.
    world.advance(25);
    world.queue.length = 0;
    await world.db.update(users).set({ digestOptOut: true }).where(eq(users.id, idle.id));
    expect(await sendDigests(world.deps)).toBe(2);
    const sent = world.queue.flatMap((job) =>
      job.type === "email" && job.email.kind === "digest" ? [job.email] : [],
    );
    expect(sent.map((e) => e.firstName).sort()).toEqual(["Asha", "Ben"]);
    expect(sent.every((e) => e.cardExpiresOn !== null)).toBe(true);
  });
});

describe("cards finished in the background", () => {
  const cardOf = async (user: TestUser) =>
    (await world.db.select().from(cards).where(eq(cards.userId, user.id)))[0];

  it("queues a finish job for a pending card, then activates it when the providers are back", async () => {
    const asha = await world.user("Asha");
    world.reviewer.failing = true;
    await asha.saveCard(CARDS.healthA);
    const card = await cardOf(asha);
    expect(world.queue).toEqual([{ type: "card.finish", cardId: card?.id }]);

    // Still down: the job throws, so the queue retries it later.
    await expect(finishPendingCard(world.deps, card?.id ?? "")).rejects.toThrow();
    expect((await cardOf(asha))?.status).toBe("pending");

    world.reviewer.failing = false;
    world.reviewer.rewrite = () => "Engineer with machine learning experience who wants to cofound";
    expect(await finishPendingCard(world.deps, card?.id ?? "")).toBe("active");
    const finished = await cardOf(asha);
    expect(finished).toMatchObject({
      status: "active",
      counterpart: "Engineer with machine learning experience who wants to cofound",
    });
    expect(finished?.embExploring).toHaveLength(1024);
    expect(world.queue.at(-1)).toEqual({ type: "card.activated", cardId: card?.id });
    // Running it again is harmless.
    expect(await finishPendingCard(world.deps, card?.id ?? "")).toBe("skipped");
  });

  it("rejects a pending card the reviewer refuses, and tells the owner why on their next look", async () => {
    const asha = await world.user("Asha");
    world.embedder.failing = true;
    await asha.saveCard(CARDS.healthA);
    world.embedder.failing = false;
    world.reviewer.verdict = { allow: false, reason: "solicitation" };
    expect(await finishPendingCard(world.deps, (await cardOf(asha))?.id ?? "")).toBe("rejected");
    expect(await cardOf(asha)).toMatchObject({
      status: "rejected",
      rejectedReason: "solicitation",
    });
    expect((await asha.findMatches()).error?.code).toBe("card_rejected");
  });

  it("does not overwrite a card the owner saved again in the meantime", async () => {
    const asha = await world.user("Asha");
    world.reviewer.failing = true;
    await asha.saveCard(CARDS.healthA);
    const stale = await cardOf(asha);
    world.reviewer.failing = false;
    await asha.saveCard({
      ...CARDS.healthA,
      offering: "A newer description of what I bring to the table",
    });
    expect(await finishPendingCard(world.deps, stale?.id ?? "")).toBe("skipped");
    expect((await cardOf(asha))?.offering).toBe("A newer description of what I bring to the table");
  });
});

describe("cards held for review", () => {
  async function flagged() {
    const ben = await world.user("Ben");
    await ben.saveCard(CARDS.healthB);
    for (let i = 0; i < 3; i++) {
      const reporter = await world.user(`Reporter${i}`);
      await reporter.saveCard(CARDS.healthA);
      const match = (await reporter.findMatches()).data.matches.find((m) => m.first_name === "Ben");
      await reporter.call("report_card", { match_id: match?.match_id, reason: "spam" });
    }
    return ben;
  }

  it("stay out of search however the owner edits them, and are not touched by background jobs", async () => {
    const ben = await flagged();
    const [card] = await world.db.select().from(cards).where(eq(cards.userId, ben.id));
    expect(card?.status).toBe("flagged");

    // The owner sees "pending", not that they were reported.
    expect((await ben.call<{ card: { status: string } }>("get_my_card")).data.card.status).toBe(
      "pending",
    );
    expect((await ben.saveCard(CARDS.healthB)).data.status).toBe("pending");
    expect((await ben.call("set_card_status", { action: "resume" })).error?.code).toBe(
      "card_pending",
    );
    expect(await finishPendingCard(world.deps, card?.id ?? "")).toBe("skipped");

    const fresh = await world.user("Fresh");
    await fresh.saveCard(CARDS.healthA);
    expect((await fresh.findMatches()).data.matches.map((m) => m.first_name)).not.toContain("Ben");
    expect((await world.db.select().from(cards).where(eq(cards.userId, ben.id)))[0]?.status).toBe(
      "flagged",
    );
  });
});

describe("new-match alerts", () => {
  /** Asha has searched, found nobody, and is waiting. */
  async function waiting() {
    const asha = await world.user("Asha");
    await asha.saveCard(CARDS.healthA);
    expect((await asha.findMatches()).data.notify_when_available).toBe(true);
    world.queue.length = 0;
    return asha;
  }
  const alerts = () =>
    world.queue.flatMap((job) =>
      job.type === "email" && job.email.kind === "match_alert" ? [job.email] : [],
    );
  const activated = () =>
    world.queue.flatMap((job) => (job.type === "card.activated" ? [job.cardId] : []));

  it("emails a waiting founder when a good match goes live, without any card text", async () => {
    const asha = await waiting();
    const ben = await world.user("Ben");
    await ben.saveCard(CARDS.healthB);
    const [cardId = ""] = activated();

    expect(await notifyWaiting(world.deps, cardId)).toBe(1);
    expect(alerts()).toEqual([
      { kind: "match_alert", userId: asha.id, to: asha.email, firstName: "Asha" },
    ]);
    const [message] = await render(alerts()[0] as Email);
    expect(message?.text).not.toContain(CARDS.healthB.exploring);
    expect(message?.text).not.toContain("Ben");
  });

  it("stays quiet for an unrelated card, for someone who opted out, and for a second match the same day", async () => {
    const asha = await waiting();
    const rob = await world.user("Rob");
    await rob.saveCard(CARDS.robots);
    expect(await notifyWaiting(world.deps, activated().at(-1) ?? "")).toBe(0);

    const ben = await world.user("Ben");
    await ben.saveCard(CARDS.healthB);
    await world.db.update(users).set({ alertsOptOut: true }).where(eq(users.id, asha.id));
    expect(await notifyWaiting(world.deps, activated().at(-1) ?? "")).toBe(0);

    await world.db.update(users).set({ alertsOptOut: false }).where(eq(users.id, asha.id));
    expect(await notifyWaiting(world.deps, activated().at(-1) ?? "")).toBe(1);
    const cara = await world.user("Cara");
    await cara.saveCard(CARDS.healthC);
    expect(await notifyWaiting(world.deps, activated().at(-1) ?? "")).toBe(0);
    world.advance(1.1);
    expect(await notifyWaiting(world.deps, activated().at(-1) ?? "")).toBe(1);
  });

  it("stops once the founder has searched and found someone", async () => {
    const asha = await waiting();
    const ben = await world.user("Ben");
    await ben.saveCard(CARDS.healthB);
    expect((await asha.findMatches()).data.matches).toHaveLength(1);
    expect(await notifyWaiting(world.deps, activated().at(-1) ?? "")).toBe(0);
  });
});
