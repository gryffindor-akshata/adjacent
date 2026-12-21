/**
 * Validation for every piece of user-written text that another user's
 * assistant may later read (card fields, intro notes, search focus).
 * See DESIGN.md section 8.1. Order matters: normalise first, then judge.
 */

// Control characters, zero-width and joiner characters, bidi overrides and
// isolates, the BOM, and the Unicode "tag" block used to hide text.
// Built from a string because a regex literal with control characters trips the linter.
const INVISIBLE = new RegExp(
  "[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F\\u00AD\\u061C\\u180E" +
    "\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u206F\\uFEFF\\u{E0000}-\\u{E007F}]",
  "gu",
);

const URL_SCHEME = /\b[a-z][a-z0-9+.-]*:\/\/\S+/i;
const WWW = /\bwww\.\S+/i;
// A short list on purpose: common TLDs that are not also ordinary words or
// file extensions, so "Node.js" and "meet.in person" are not treated as links.
const BARE_DOMAIN =
  /\b[a-z0-9-]{2,}\.(?:com|net|org|io|ai|co|dev|app|xyz|gg|ly|link|site|page)\b(?!\.[a-z])/i;
const EMAIL = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
const HANDLE = /(?:^|\s)@[a-z0-9_]{2,}/i;
// Nine or more digits, allowing the usual separators between them.
const PHONE = /(?:\+?\d[\s().-]*){9,}/;
const MARKUP = /<[^>]{1,200}>|```|\{\{[\s\S]*?\}\}|\[[^\]]*\]\([^)]*\)/;

export type TextRule = { min: number; max: number; label: string };

export const CARD_FIELD: Omit<TextRule, "label"> = { min: 20, max: 280 };
export const NOTE: Omit<TextRule, "label"> = { min: 20, max: 500 };
export const FOCUS: Omit<TextRule, "label"> = { min: 3, max: 280 };

export type TextResult = { ok: true; value: string } | { ok: false; message: string };

export function normalise(raw: string): string {
  return raw.normalize("NFKC").replace(INVISIBLE, "").replace(/\s+/gu, " ").trim();
}

export function validateText(raw: string, rule: TextRule): TextResult {
  const value = normalise(raw);
  const length = [...value].length;
  const { label, min, max } = rule;

  if (length < min) return { ok: false, message: `${label} must be at least ${min} characters.` };
  if (length > max) return { ok: false, message: `${label} must be at most ${max} characters.` };
  if (URL_SCHEME.test(value) || WWW.test(value) || BARE_DOMAIN.test(value)) {
    return { ok: false, message: `${label} must not contain links or web addresses.` };
  }
  if (EMAIL.test(value)) {
    return { ok: false, message: `${label} must not contain an email address.` };
  }
  if (HANDLE.test(value)) {
    return { ok: false, message: `${label} must not contain social media handles.` };
  }
  if (PHONE.test(value)) {
    return { ok: false, message: `${label} must not contain a phone number.` };
  }
  if (MARKUP.test(value)) {
    return { ok: false, message: `${label} must be plain text without markup.` };
  }
  const letters = value.match(/\p{L}/gu)?.length ?? 0;
  if (letters / length < 0.6) {
    return { ok: false, message: `${label} must be written in plain language.` };
  }
  return { ok: true, value };
}

/**
 * Reduces a name from an identity provider to something safe to show other
 * users outside the untrusted block: letters, spaces, hyphens and apostrophes
 * only, at most 40 characters. A Google profile name is chosen by its owner,
 * so it gets the same suspicion as any other user-written text.
 */
export function sanitiseName(raw: string | undefined, fallback: string): string {
  const cleaned = normalise(raw ?? "")
    .replace(/[^\p{L}\p{M} '\u2019-]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  const clipped = [...cleaned].slice(0, 40).join("").trim();
  return /\p{L}/u.test(clipped) ? clipped : fallback;
}
