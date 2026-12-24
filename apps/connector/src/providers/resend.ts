import type { OutgoingEmail } from "../email/templates";

/** The provider refused the message itself. Retrying will not help. */
export class PermanentEmailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentEmailError";
  }
}

export type EmailSender = { send(message: OutgoingEmail): Promise<void> };

/**
 * Delivery through Resend's HTTP API. Rate limits, timeouts and server errors
 * throw a plain Error so the queue retries; a 4xx that describes a bad message
 * throws PermanentEmailError so it is dropped and logged instead of retried forever.
 */
export function resendSender(options: {
  apiKey: string;
  from: string;
  fetch: typeof fetch;
}): EmailSender {
  return {
    async send(message) {
      const response = await options.fetch("https://api.resend.com/emails", {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json",
          // The same logical email always carries the same key, so a retry
          // after a lost response cannot deliver a second copy.
          "idempotency-key": message.idempotencyKey,
        },
        body: JSON.stringify({
          from: options.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          html: message.html,
          ...(message.replyTo ? { reply_to: message.replyTo } : {}),
          ...(message.headers ? { headers: message.headers } : {}),
        }),
      });
      if (response.ok) return;
      if (response.status === 429 || response.status === 409 || response.status >= 500) {
        throw new Error(`email provider returned ${response.status}`);
      }
      throw new PermanentEmailError(`email provider rejected the message with ${response.status}`);
    },
  };
}
