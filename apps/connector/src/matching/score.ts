import type { Candidate } from "../ports";

/** Weights from DESIGN.md section 7.1. Tuned on the eval set in milestone 4. */
export const WEIGHTS = { topic: 0.5, callerNeeds: 0.25, candidateNeeds: 0.25 } as const;

/** Vector-only threshold used when no model re-rank is available. */
export const VECTOR_FLOOR = 0.45;

export const CANDIDATE_POOL = 15;
export const MAX_MATCHES = 5;

export function combine(
  parts: Pick<Candidate, "topic" | "callerNeeds" | "candidateNeeds">,
): number {
  return (
    WEIGHTS.topic * parts.topic +
    WEIGHTS.callerNeeds * parts.callerNeeds +
    WEIGHTS.candidateNeeds * parts.candidateNeeds
  );
}
