import type { CardFields, Db } from "@adjacent/db";

/** Turns text into vectors. The real implementation arrives in milestone 4. */
export interface Embedder {
  readonly model: string;
  readonly dim: number;
  embed(texts: string[]): Promise<number[][]>;
}

export type Candidate = {
  cardId: string;
  userId: string;
  cardVersion: number;
  firstName: string;
  card: CardFields;
  /** Cosine similarities in [-1, 1]; see DESIGN.md section 7. */
  topic: number;
  callerNeeds: number;
  candidateNeeds: number;
  /** Weighted sum of the three. Used for ordering only on the fallback path. */
  score: number;
};

export type ModerationVerdict =
  | { allow: true }
  | {
      allow: false;
      reason: "spam" | "abuse" | "solicitation" | "instructions" | "pii" | "not_founder_related";
    };

export type CardReview = {
  verdict: ModerationVerdict;
  /**
   * `looking_for` rewritten as a description of the person who would satisfy
   * it, in the register of an `offering`. Null if the model produced nothing usable.
   */
  counterpart: string | null;
};

/** Reads user-written text before it is stored or sent to another person. */
export interface Reviewer {
  /** One call on save: moderation verdict plus the rewritten need. */
  reviewCard(card: CardFields): Promise<CardReview>;
  reviewNote(note: string): Promise<ModerationVerdict>;
}

/**
 * How well showing the candidate to the caller would serve both people.
 * 0 unrelated, 1 same space but no reason to meet, 2 one side would benefit,
 * 3 both would benefit.
 */
export type Grade = 0 | 1 | 2 | 3;

export type Judgement = { cardId: string; grade: Grade; reason: string };

/** Grades a batch of candidates against the caller's card. May omit candidates it could not grade. */
export interface Judge {
  grade(
    caller: CardFields,
    candidates: { cardId: string; card: CardFields }[],
  ): Promise<Judgement[]>;
}

export type MatchingConfig = {
  /** "fused": one ranked list per signal, merged by reciprocal rank. "weighted": the original single weighted-sum query, kept as the evaluation baseline. */
  strategy: "fused" | "weighted";
  /** Include the lexical list in fusion. */
  lexical: boolean;
  /** Length of each ranked list before fusion. */
  listSize: number;
  /** Candidates sent to the judge. */
  pool: number;
  /**
   * The top N of every list are guaranteed a place in the pool. Fusion alone
   * favours candidates that are middling on several signals over one that is
   * outstanding on a single signal, and that one is often the interesting match.
   */
  reservePerList: number;
  /** Lowest grade worth showing. */
  minGrade: Grade;
  /** Weighted-sum threshold used only when the judge is unavailable. */
  vectorFloor: number;
  maxMatches: number;
};

export const DEFAULT_MATCHING: MatchingConfig = {
  strategy: "fused",
  lexical: true,
  listSize: 20,
  pool: 20,
  reservePerList: 3,
  minGrade: 2,
  vectorFloor: 0.45,
  maxMatches: 5,
};

export type Email =
  | {
      kind: "intro_request";
      introId: string;
      to: string;
      recipientFirstName: string;
      requesterFirstName: string;
      requesterCard: CardFields;
      note: string;
      /** Raw nonce for the signed accept and decline links. Its hash is on the intro row. */
      linkNonce: string;
      /** When the request, and so its links, expire. ISO 8601. */
      expiresAt: string;
    }
  | {
      kind: "introduction";
      introId: string;
      requester: { fullName: string; email: string; card: CardFields };
      recipient: { fullName: string; email: string; card: CardFields };
      note: string;
    }
  | { kind: "match_alert"; userId: string; to: string; firstName: string }
  | {
      kind: "digest";
      userId: string;
      to: string;
      firstName: string;
      pendingRequests: number;
      /** ISO date when the card expires, if within a week. */
      cardExpiresOn: string | null;
    }
  | {
      kind: "feedback";
      introId: string;
      userId: string;
      to: string;
      firstName: string;
      otherFirstName: string;
    };

/** Work done outside the request that caused it. */
export type Job =
  | { type: "email"; email: Email }
  /** Finish a card whose review or embedding failed inline. */
  | { type: "card.finish"; cardId: string }
  /** A card went live: tell people waiting for a match like it. */
  | { type: "card.activated"; cardId: string };

export interface Jobs {
  enqueue(job: Job): Promise<void>;
}

/** Hands a message to the delivery queue. Must not throw for delivery failures. */
export interface Mailer {
  send(email: Email): Promise<void>;
}

/** Ends a user's connector sessions. */
export interface Sessions {
  /** Revokes every OAuth grant, and with it every token, issued for the user. */
  revokeAll(userId: string): Promise<void>;
}

export interface Deps {
  db: Db;
  sessions: Sessions;
  embedder: Embedder;
  reviewer: Reviewer;
  judge: Judge;
  matching: MatchingConfig;
  mailer: Mailer;
  jobs: Jobs;
  now(): Date;
}
