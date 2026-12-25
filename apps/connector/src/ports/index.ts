import type { CardFields, Db } from "@adjacent/db";

/** Turns text into vectors. The only model this server runs. */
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
  /** Weighted sum of the three: the relevance floor and the "strong match" test. */
  score: number;
  /** Similarity of their problem to the topic the caller named for this search, if any. */
  focus?: number;
  /** A note from the people who run the service, when they suggested this match by hand. */
  teamNote?: string;
};

export type MatchingConfig = {
  /** "fused": one ranked list per signal, merged by reciprocal rank. "weighted": a single weighted-sum query, kept as the evaluation baseline. */
  strategy: "fused" | "weighted";
  /** Include the lexical list in fusion. */
  lexical: boolean;
  /** Length of each ranked list before fusion. */
  listSize: number;
  /** Candidates returned to the caller's assistant, which makes the final choice. */
  pool: number;
  /**
   * The top N of every list are guaranteed a place in the pool. Fusion alone
   * favours candidates that are middling on several signals over one that is
   * outstanding on a single signal, and that one is often the interesting match.
   */
  reservePerList: number;
  /**
   * A candidate is not returned when its strongest signal (topic, their offer
   * against my need, their need against my offer) is below this. 0 means off:
   * the top `pool` by rank are returned and the assistant does all the
   * rejecting. Off by default, because the right value depends on the embedding
   * model and a wrong one silently loses matches. Calibrate before raising it.
   */
  candidateFloor: number;
  /**
   * Level at which a pair counts as a strong match without anyone reading the
   * cards: the weighted similarity, and one side's need against the other's
   * offer, must both reach it (`isStrong`). Decides who is waiting for a better match and
   * when a new card is worth an email.
   */
  strongFloor: number;
  /** How many candidates the assistant is told to show at most. */
  maxShown: number;
};

export const DEFAULT_MATCHING: MatchingConfig = {
  strategy: "fused",
  lexical: true,
  listSize: 20,
  pool: 20,
  reservePerList: 3,
  candidateFloor: 0,
  strongFloor: 0.55,
  maxShown: 5,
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
  /** Finish a card whose embedding failed inline. */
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
  matching: MatchingConfig;
  mailer: Mailer;
  jobs: Jobs;
  now(): Date;
}
