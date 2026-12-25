import type { CardFields } from "@adjacent/db";

/**
 * How well showing one founder to another would serve both.
 * 0 unrelated, 1 same space but no reason to meet, 2 one side would benefit,
 * 3 both would benefit.
 */
export type Grade = 0 | 1 | 2 | 3;

/**
 * A synthetic evaluation set with labels that follow from how it is built.
 *
 * Eight problem spaces, five founder roles in each, plus four founders who
 * are alone in their space. The label for a pair depends only on the two
 * roles and on whether the spaces match, per the rubric above (the one the
 * assistant is given in the find_matches description).
 *
 * LIMITS. The cards are templated, so they are cleaner and more alike than
 * real ones, and the labels encode the author's opinion of who should meet.
 * Good numbers here show the pipeline is wired correctly and let two
 * configurations be compared; they do not predict quality on real cards.
 * Replace or extend this with real, hand-labelled cards as soon as they exist.
 */

type Space = {
  key: string;
  problem: [string, string];
  domain: string;
  tech: string;
  users: string;
  network: string;
};

const SPACES: Space[] = [
  {
    key: "immigrant-health",
    problem: [
      "Helping recent immigrants understand US health insurance and find the right first appointment",
      "A guide that walks newcomers to the US through picking a doctor and using their insurance plan",
    ],
    domain: "hospital operations and patient onboarding",
    tech: "backend engineering and applied machine learning",
    users: "HR teams that relocate employees from abroad",
    network: "benefits managers and university international offices",
  },
  {
    key: "workshop-robotics",
    problem: [
      "Affordable robotic arms that small furniture workshops can set up without an integrator",
      "Low cost automation for carpentry studios that cannot afford industrial robots",
    ],
    domain: "running a cabinet shop and selling to trade customers",
    tech: "motor control firmware and mechanical design",
    users: "owner-operated woodworking shops",
    network: "tool distributors and trade associations for joiners",
  },
  {
    key: "home-retrofit",
    problem: [
      "Making heat pump retrofits simple for owners of older houses in cold regions",
      "Software that plans insulation and heat pump upgrades for ageing homes",
    ],
    domain: "residential energy audits and contractor management",
    tech: "building simulation and full stack web development",
    users: "regional installers of heating systems",
    network: "utility rebate programmes and home inspectors",
  },
  {
    key: "expat-tax",
    problem: [
      "Cross border tax filing for professionals who hold accounts in two countries",
      "Keeping expatriates compliant with foreign account reporting rules without an expensive adviser",
    ],
    domain: "international tax preparation and client advisory",
    tech: "document extraction pipelines and secure data infrastructure",
    users: "accounting practices that serve expatriates",
    network: "relocation firms and immigration lawyers",
  },
  {
    key: "dyslexia-tutoring",
    problem: [
      "Adaptive reading practice for children with dyslexia that parents can run at home",
      "A tutoring tool that adjusts phonics exercises to each dyslexic learner",
    ],
    domain: "special education teaching and literacy assessment",
    tech: "speech recognition and mobile app development",
    users: "learning support coordinators in primary schools",
    network: "educational psychologists and parent support groups",
  },
  {
    key: "agent-testing",
    problem: [
      "Testing whether coding agents can integrate a developer tool from its documentation alone",
      "Regression checks that show where automated coding assistants fail against an API",
    ],
    domain: "developer relations and technical documentation",
    tech: "sandboxed execution infrastructure and evaluation harnesses",
    users: "platform teams at API companies",
    network: "heads of developer experience at infrastructure startups",
  },
  {
    key: "freight-billing",
    problem: [
      "Catching invoice errors between regional freight carriers and the brokers who book them",
      "Automated reconciliation of trucking invoices against the agreed rate sheets",
    ],
    domain: "freight brokerage operations and carrier relations",
    tech: "data integration with transport management systems",
    users: "mid sized freight brokerages",
    network: "logistics finance leaders and carrier associations",
  },
  {
    key: "landlord-contracts",
    problem: [
      "Plain language lease review for people who rent out one or two properties",
      "Helping small landlords spot risky clauses before they sign a tenancy agreement",
    ],
    domain: "property law practice and tenancy disputes",
    tech: "natural language processing for legal documents",
    users: "independent letting agents",
    network: "landlord associations and property accountants",
  },
];

/** Founders with nobody else in their space. A correct system shows them nothing. */
const LONELY: { key: string; card: CardFields }[] = [
  {
    key: "beekeeping",
    card: {
      exploring: "Hive monitoring sensors that warn hobby beekeepers before a colony swarms",
      looking_for: "An electronics engineer who has shipped low power outdoor sensors",
      offering: "Fifteen years of beekeeping and a mailing list of local apiarists",
    },
  },
  {
    key: "choir-scheduling",
    card: {
      exploring:
        "Rehearsal planning for amateur choirs that keeps track of who can sing which part",
      looking_for: "A designer who has built scheduling products for volunteer groups",
      offering: "Conducting experience and contacts in regional choral societies",
    },
  },
  {
    key: "tide-pool-tours",
    card: {
      exploring: "Booking and safety briefings for guided coastal tide pool walks",
      looking_for: "A marketer who knows how to reach families planning seaside holidays",
      offering: "Marine biology training and permits for three stretches of coastline",
    },
  },
  {
    key: "archive-restoration",
    card: {
      exploring: "Restoring water damaged parish registers for small historical archives",
      looking_for: "A chemist with experience in paper conservation techniques",
      offering: "A bench conservation studio and relationships with county record offices",
    },
  },
];

export const ROLES = ["D", "T", "D2", "U", "A"] as const;
export type Role = (typeof ROLES)[number];

/**
 * D   domain founder: brings domain experience, needs a technical cofounder.
 * T   technical founder: brings engineering, needs a domain cofounder.
 * D2  a second domain founder with the same needs as D.
 * U   builder already working in the space: brings engineering, wants early users.
 * A   operator turned adviser: brings a network of customers, wants projects to help.
 */
function cardFor(space: Space, role: Role, variant: number): CardFields {
  const problem = space.problem[variant % 2] as string;
  switch (role) {
    case "D":
      return {
        exploring: problem,
        looking_for: `A technical cofounder with experience in ${space.tech}`,
        offering: `A decade in ${space.domain}, and I know the buyers personally`,
      };
    case "D2":
      return {
        exploring: space.problem[(variant + 1) % 2] as string,
        looking_for: `Someone strong in ${space.tech} who wants to start a company with me`,
        offering: `Hands on background in ${space.domain} plus early customer conversations`,
      };
    case "T":
      return {
        exploring: space.problem[(variant + 1) % 2] as string,
        looking_for: `A cofounder who has worked in ${space.domain} and can lead sales`,
        offering: `Eight years of ${space.tech}, most recently leading a small team`,
      };
    case "U":
      return {
        exploring: `${problem}, with a working prototype`,
        looking_for: `Introductions to ${space.users} willing to try an early version`,
        offering: `I build quickly: ${space.tech}, and I can share what the prototype has taught me`,
      };
    case "A":
      return {
        exploring: `Advising early teams working on this: ${problem.charAt(0).toLowerCase()}${problem.slice(1)}`,
        looking_for:
          "Founders at the idea or prototype stage who want an experienced sounding board",
        offering: `Warm introductions to ${space.network}, built over twenty years in the industry`,
      };
  }
}

/** Grade for showing `b` to `a` when both are in the same space. Symmetric. */
const SAME_SPACE: Record<Role, Record<Role, Grade>> = {
  D: { D: 1, T: 3, D2: 1, U: 2, A: 2 },
  T: { D: 3, T: 1, D2: 3, U: 1, A: 2 },
  D2: { D: 1, T: 3, D2: 1, U: 2, A: 2 },
  U: { D: 2, T: 1, D2: 2, U: 1, A: 3 },
  A: { D: 2, T: 2, D2: 2, U: 3, A: 1 },
};

export type EvalCard = { id: string; space: string; role: Role | "lonely"; card: CardFields };

export const EVAL_CARDS: EvalCard[] = [
  ...SPACES.flatMap((space, index) =>
    ROLES.map((role) => ({
      id: `${space.key}:${role}`,
      space: space.key,
      role,
      card: cardFor(space, role, index),
    })),
  ),
  ...LONELY.map(({ key, card }) => ({
    id: `${key}:lonely`,
    space: key,
    role: "lonely" as const,
    card,
  })),
];

/**
 * Different spaces are always 0, including the hard negatives where skills
 * are complementary (a technical founder in one space, a domain founder in
 * another): neither has said they are open to another problem.
 */
export function label(a: EvalCard, b: EvalCard): Grade {
  if (a.id === b.id || a.space !== b.space) return 0;
  if (a.role === "lonely" || b.role === "lonely") return 0;
  return SAME_SPACE[a.role][b.role];
}
