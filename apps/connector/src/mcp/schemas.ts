import { z } from "zod";

const field = (what: string) =>
  z.string().describe(`${what} Plain text, 20 to 280 characters, no links or contact details.`);

export const cardSchema = z.object({
  exploring: field("What the user is working on or exploring."),
  looking_for: field("Who or what the user wants to find."),
  offering: field("What the user brings."),
});

/** What save_card accepts: the card, plus the assistant's own rewrite of the need. */
export const saveCardSchema = cardSchema.extend({
  looking_for_profile: z
    .string()
    .optional()
    .describe(
      "Write this yourself from looking_for alone: one sentence describing the person who would answer it, phrased the way that person would describe what they offer (for example looking_for 'a technical cofounder who has built scheduling software' becomes 'Engineer who has built scheduling software and wants to cofound'). Used only for matching and never shown to anyone. Add nothing that is not in looking_for. Plain text, 20 to 280 characters, no links or contact details.",
    ),
});

export const cardStatusSchema = z.enum(["pending", "active", "paused", "expired", "rejected"]);
export const introStatusSchema = z.enum(["pending", "accepted", "declined", "expired"]);

export const contactSchema = z.object({ full_name: z.string(), email: z.string() });

/** Annotation presets. Every tool states all four hints explicitly. */
export const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
export const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
/** Writes that reach another person (an email is sent). */
export const WRITE_OUTBOUND = { ...WRITE, openWorldHint: true } as const;
export const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;
