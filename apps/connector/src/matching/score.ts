import type { Candidate } from "../ports";

/** Weights of the original weighted-sum score. Now used only for the baseline strategy and the fallback threshold. */
export const WEIGHTS = { topic: 0.5, callerNeeds: 0.25, candidateNeeds: 0.25 } as const;

export function combine(
  parts: Pick<Candidate, "topic" | "callerNeeds" | "candidateNeeds">,
): number {
  return (
    WEIGHTS.topic * parts.topic +
    WEIGHTS.callerNeeds * parts.callerNeeds +
    WEIGHTS.candidateNeeds * parts.candidateNeeds
  );
}

/**
 * Reciprocal rank fusion. Each list votes 1 / (k + rank) for its items, so an
 * item near the top of any list does well and no list's raw scores need to be
 * comparable with another's. k = 60 is the constant from the original paper.
 */
export function reciprocalRankFusion(lists: string[][], k = 60): string[] {
  const totals = new Map<string, number>();
  for (const list of lists) {
    list.forEach((id, index) => {
      totals.set(id, (totals.get(id) ?? 0) + 1 / (k + index + 1));
    });
  }
  // Ties broken by ID so the order is deterministic.
  return [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([id]) => id);
}
