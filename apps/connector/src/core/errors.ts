export const ERROR_CODES = [
  "no_card",
  "card_pending",
  "card_paused",
  "card_rejected",
  "card_expired",
  "validation_failed",
  "not_found",
  "quota_exceeded",
  "rate_limited",
  "already_requested",
  "recipient_unavailable",
  "not_allowed",
  "temporarily_unavailable",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * An expected failure that the assistant can explain to the user. Messages are
 * written for that purpose and must never contain another user's text.
 */
export class ToolError extends Error {
  readonly code: ErrorCode;
  readonly retryAfterSeconds: number | undefined;
  readonly fields: Record<string, string> | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    options: { retryAfterSeconds?: number; fields?: Record<string, string> } = {},
  ) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.fields = options.fields;
  }
}
