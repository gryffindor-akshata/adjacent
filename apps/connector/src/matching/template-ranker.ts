import type { CardFields } from "@adjacent/db";
import type { Candidate, Ranked, Ranker } from "../ports";
import { VECTOR_FLOOR } from "./score";

/**
 * Vector-order ranking with a fixed-wording reason. This is the fallback path
 * of DESIGN.md section 7.2 and the only ranker until milestone 4 adds the
 * model re-rank. The reason is chosen from fixed sentences so it can never
 * carry another user's text.
 */
export class TemplateRanker implements Ranker {
  async rank(_caller: CardFields, candidates: Candidate[]): Promise<Ranked[]> {
    return candidates
      .filter((c) => c.score >= VECTOR_FLOOR)
      .sort((a, b) => b.score - a.score)
      .map((c) => ({ cardId: c.cardId, fit: c.score, reason: reasonFor(c) }));
  }
}

function reasonFor(c: Candidate): string {
  const mutual = c.callerNeeds >= 0.5 && c.candidateNeeds >= 0.5;
  if (mutual)
    return "Working on a similar problem, and each of you offers what the other is looking for.";
  if (c.callerNeeds >= 0.5)
    return "Working on a similar problem, and offers what you are looking for.";
  if (c.candidateNeeds >= 0.5)
    return "Working on a similar problem, and is looking for what you offer.";
  return "Working on a similar problem.";
}
