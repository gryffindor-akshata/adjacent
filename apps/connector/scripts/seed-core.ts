import type { CardFields } from "@adjacent/db";
import { cards, users } from "@adjacent/db";
import { eq, like } from "drizzle-orm";
import { addDays, LIMITS } from "../src/core/shared";
import { uuidv7 } from "../src/ids";
import type { Deps } from "../src/ports";

/** Google subject prefix that marks an account as demo data. Real subjects are numeric. */
export const SEED_PREFIX = "seed:";

/** `profile` is the need rewritten as the person who would answer it, as an assistant would send it. */
export type SeedFounder = { key: string; firstName: string; card: CardFields; profile: string };

/**
 * Demo founders, so that a reviewer or first user who publishes a card about
 * any of these topics finds someone. They are clearly fictional people.
 */
export const SEED_FOUNDERS: SeedFounder[] = [
  {
    key: "health-domain",
    firstName: "Priya",
    card: {
      exploring:
        "Helping people who are new to the US book their first doctor's appointment and understand their insurance",
      looking_for: "A technical cofounder who has built scheduling or insurance software",
      offering: "Eight years in hospital operations and a waiting list of forty families",
    },
    profile:
      "Engineer who has built scheduling or insurance software and wants to cofound a company",
  },
  {
    key: "health-tech",
    firstName: "Marcus",
    card: {
      exploring:
        "A guide that walks newcomers to the US through choosing a doctor and using their health plan",
      looking_for: "A cofounder who has worked in patient onboarding or hospital operations",
      offering:
        "Backend engineering and applied machine learning, six years at a health insurance company",
    },
    profile:
      "Operator with experience in patient onboarding and hospital operations who wants to cofound",
  },
  {
    key: "devtools-tech",
    firstName: "Lena",
    card: {
      exploring:
        "Testing whether coding agents can integrate a developer tool using only its documentation",
      looking_for: "Developer relations leads at API companies willing to try an early version",
      offering: "A working evaluation harness and experience running sandboxed infrastructure",
    },
    profile: "Developer relations lead at an API company who is willing to try early tools",
  },
  {
    key: "devtools-domain",
    firstName: "Tomas",
    card: {
      exploring:
        "Why coding assistants fail to set up third party APIs, and how documentation should change",
      looking_for: "An engineer who has built evaluation or sandboxing infrastructure",
      offering: "Ten years in developer relations and introductions to platform teams",
    },
    profile: "Engineer who has built evaluation harnesses and sandboxing infrastructure",
  },
  {
    key: "climate-domain",
    firstName: "Ingrid",
    card: {
      exploring: "Making heat pump retrofits simple for owners of older houses in cold regions",
      looking_for: "A full stack developer interested in building energy modelling tools",
      offering: "A career in residential energy audits and relationships with regional installers",
    },
    profile: "Full stack developer interested in building energy modelling tools",
  },
  {
    key: "climate-tech",
    firstName: "Kofi",
    card: {
      exploring: "Software that plans insulation and heat pump upgrades for ageing homes",
      looking_for: "Someone who knows residential energy audits and how installers win work",
      offering: "Building simulation experience and full stack web development",
    },
    profile: "Residential energy auditor who knows how installers win work",
  },
];

/**
 * Where a demo founder's email goes. With an inbox, plus-addressing sends
 * everything to one real mailbox ("you+adjacent-demo-priya@example.com"), so
 * an introduction request to a demo founder is a real, answerable email.
 * Without one, the reserved .invalid domain guarantees nothing is delivered
 * to a stranger.
 */
export function seedAddress(inbox: string | undefined, founder: SeedFounder): string {
  const tag = `adjacent-demo-${founder.firstName.toLowerCase()}`;
  if (!inbox) return `${tag}@demo.invalid`;
  const at = inbox.lastIndexOf("@");
  if (at < 1) throw new Error("SEED_INBOX must be an email address");
  return `${inbox.slice(0, at).split("+")[0]}+${tag}${inbox.slice(at)}`.toLowerCase();
}

/**
 * Creates or refreshes the demo founders. Cards are embedded with the given
 * embedder, which MUST be the model the deployed Worker uses: vectors from
 * different models cannot be compared.
 */
export async function seedDemo(
  deps: Pick<Deps, "db" | "embedder" | "now">,
  options: { inbox?: string | undefined; founders?: SeedFounder[] } = {},
): Promise<{ created: number; updated: number }> {
  const now = deps.now();
  let created = 0;
  let updated = 0;
  for (const founder of options.founders ?? SEED_FOUNDERS) {
    const sub = `${SEED_PREFIX}${founder.key}`;
    const email = seedAddress(options.inbox, founder);
    const [existing] = await deps.db.select().from(users).where(eq(users.googleSub, sub)).limit(1);
    const userId = existing?.id ?? uuidv7(now.getTime());
    const profile = {
      email,
      firstName: founder.firstName,
      fullName: `${founder.firstName} (demo)`,
    };
    if (existing) await deps.db.update(users).set(profile).where(eq(users.id, userId));
    else
      await deps.db
        .insert(users)
        .values({ id: userId, googleSub: sub, createdAt: now, ...profile });

    const counterpart = founder.profile;
    const [exploring, need, offering] = await deps.embedder.embed([
      founder.card.exploring,
      counterpart,
      founder.card.offering,
    ]);
    const values = {
      exploring: founder.card.exploring,
      lookingFor: founder.card.looking_for,
      offering: founder.card.offering,
      counterpart,
      embExploring: exploring ?? null,
      embLookingFor: need ?? null,
      embOffering: offering ?? null,
      embedModel: deps.embedder.model,
      status: "active" as const,
      // Demo cards do not lapse while they are being re-seeded.
      expiresAt: addDays(now, LIMITS.cardTtlDays),
      updatedAt: now,
    };
    const [card] = await deps.db
      .select({ id: cards.id, version: cards.version })
      .from(cards)
      .where(eq(cards.userId, userId))
      .limit(1);
    if (card) {
      await deps.db
        .update(cards)
        .set({ ...values, version: card.version + 1 })
        .where(eq(cards.id, card.id));
      updated++;
    } else {
      await deps.db.insert(cards).values({ id: uuidv7(now.getTime()), userId, ...values });
      created++;
    }
  }
  return { created, updated };
}

/** Removes every demo founder and, by cascade, their cards and introductions. */
export async function removeDemo(deps: Pick<Deps, "db">): Promise<number> {
  const removed = await deps.db
    .delete(users)
    .where(like(users.googleSub, `${SEED_PREFIX}%`))
    .returning({ id: users.id });
  return removed.length;
}
