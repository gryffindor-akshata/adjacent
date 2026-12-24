import { finishPendingCard, notifyWaiting } from "../core/background";
import { type RenderContext, renderEmail } from "../email/templates";
import type { Deps, Job } from "../ports";
import { type EmailSender, PermanentEmailError } from "../providers/resend";

export type JobContext = { deps: Deps; sender: EmailSender; render: Omit<RenderContext, "now"> };

/**
 * Runs one job. Returns "done" when the message should be acknowledged, and
 * throws when it should be retried. A job that can never succeed is logged
 * and acknowledged, so it does not block the queue until it dead-letters.
 */
export async function handleJob(job: Job, ctx: JobContext): Promise<"done"> {
  switch (job.type) {
    case "email": {
      const messages = await renderEmail(job.email, { ...ctx.render, now: ctx.deps.now() });
      for (const message of messages) {
        try {
          await ctx.sender.send(message);
        } catch (error) {
          if (!(error instanceof PermanentEmailError)) throw error;
          // No addresses or content in the log line.
          console.error(
            JSON.stringify({
              level: "error",
              message: "email dropped",
              kind: job.email.kind,
              reason: error.message,
            }),
          );
        }
      }
      return "done";
    }
    case "card.finish":
      await finishPendingCard(ctx.deps, job.cardId);
      return "done";
    case "card.activated":
      await notifyWaiting(ctx.deps, job.cardId);
      return "done";
  }
}

/** Seconds to wait before the next attempt: 1, 2, 4, 8 minutes, then 15. */
export function retryDelay(attempts: number): number {
  return Math.min(60 * 2 ** Math.max(0, attempts - 1), 900);
}
