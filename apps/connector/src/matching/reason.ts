import type { CardFields } from "@adjacent/db";
import type { Candidate } from "../ports";
import { normalise } from "../safety/validate";

export const MAX_REASON = 160;

/** Fixed-wording reasons. They cannot carry another user's text. */
export function templateReason(c: Pick<Candidate, "callerNeeds" | "candidateNeeds">): string {
  const theyOffer = c.callerNeeds >= 0.5;
  const theyNeed = c.candidateNeeds >= 0.5;
  if (theyOffer && theyNeed)
    return "Working on a similar problem, and each of you offers what the other is looking for.";
  if (theyOffer) return "Working on a similar problem, and offers what you are looking for.";
  if (theyNeed) return "Working on a similar problem, and is looking for what you offer.";
  return "Working on a similar problem.";
}

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The reason line is shown outside the untrusted block, so it must be the
 * judge's words and not the candidate's. A model can be talked into echoing
 * its input; this refuses any reason that repeats a run of five or more
 * consecutive words from the candidate's card, or that fails the plain-text rules.
 */
export function safeReason(raw: string, candidate: CardFields): string | null {
  const reason = normalise(raw);
  if (reason.length < 10 || [...reason].length > MAX_REASON) return null;
  if (/[<>{}`]|https?:|www\.|@/i.test(reason)) return null;

  const theirs = ` ${words(`${candidate.exploring} ${candidate.looking_for} ${candidate.offering}`).join(" ")} `;
  const mine = words(reason);
  for (let i = 0; i + 5 <= mine.length; i++) {
    if (theirs.includes(` ${mine.slice(i, i + 5).join(" ")} `)) return null;
  }
  return reason;
}
