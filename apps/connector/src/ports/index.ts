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
  /** Component similarities in [-1, 1]; see DESIGN.md section 7.1. */
  topic: number;
  callerNeeds: number;
  candidateNeeds: number;
  score: number;
};

export type Ranked = { cardId: string; fit: number; reason: string };

/** Orders candidates and writes the one-line reason. `reason` must not quote card text. */
export interface Ranker {
  rank(caller: CardFields, candidates: Candidate[]): Promise<Ranked[]>;
}

export type ModerationVerdict =
  | { allow: true }
  | {
      allow: false;
      reason: "spam" | "abuse" | "solicitation" | "instructions" | "pii" | "not_founder_related";
    };

export interface Moderator {
  check(input: { kind: "card" | "note"; texts: string[] }): Promise<ModerationVerdict>;
}

export type Email =
  | {
      kind: "intro_request";
      introId: string;
      to: string;
      recipientFirstName: string;
      requesterFirstName: string;
      requesterCard: CardFields;
      note: string;
      /** Raw nonce for the signed accept/decline links (milestone 5). */
      linkNonce: string;
    }
  | {
      kind: "introduction";
      introId: string;
      requester: { fullName: string; email: string; card: CardFields };
      recipient: { fullName: string; email: string; card: CardFields };
      note: string;
    };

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
  ranker: Ranker;
  moderator: Moderator;
  mailer: Mailer;
  now(): Date;
}
