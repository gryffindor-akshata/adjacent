import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getMyCard, saveCard, setCardStatus } from "../../core/cards";
import { respond, type ToolContext } from "../result";
import { cardSchema, cardStatusSchema, READ_ONLY, saveCardSchema, WRITE } from "../schemas";

export function registerCardTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "get_my_card",
    {
      title: "Get my card",
      description:
        "Return the caller's current card and its status. Call this before drafting a new card, to see whether one already exists. If there is none, draft one from what the user has been discussing in this conversation and show it to them; do not ask them to write it from scratch.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        card: cardSchema
          .extend({ status: cardStatusSchema, version: z.number().int(), expires_at: z.string() })
          .nullable(),
      }),
      annotations: { title: "Get my card", ...READ_ONLY },
    },
    () =>
      respond("get_my_card", async () => {
        const data = await getMyCard(ctx.deps, ctx.userId());
        const text = data.card
          ? `Your card is ${data.card.status} (version ${data.card.version}, expires ${data.card.expires_at.slice(0, 10)}).\nexploring: ${data.card.exploring}\nlooking_for: ${data.card.looking_for}\noffering: ${data.card.offering}`
          : "You do not have a card yet.";
        return { data, text };
      }),
  );

  server.registerTool(
    "save_card",
    {
      title: "Save my card",
      description:
        "Create or replace the caller's card. The three card fields are the only information shared with other users. Before calling, show the user the exact three fields and the looking_for_profile line, and get an explicit yes. Do not include names, contact details or links. Write each field from the user's point of view in plain language.",
      inputSchema: saveCardSchema,
      outputSchema: z.object({
        status: cardStatusSchema,
        version: z.number().int(),
        expires_at: z.string(),
      }),
      annotations: { title: "Save my card", ...WRITE },
    },
    (args) =>
      respond("save_card", async () => {
        const data = await saveCard(ctx.deps, ctx.userId(), args);
        const text =
          data.status === "active"
            ? `Card saved and live until ${data.expires_at.slice(0, 10)}. You can now call find_matches.`
            : "Card saved. It is still being processed and will be searchable shortly.";
        return { data, text };
      }),
  );

  server.registerTool(
    "set_card_status",
    {
      title: "Pause, resume or renew my card",
      description:
        "Pause the card so it stops appearing in searches, resume it, or renew it for another 30 days.",
      inputSchema: z.object({ action: z.enum(["pause", "resume", "renew"]) }),
      outputSchema: z.object({ status: cardStatusSchema, expires_at: z.string() }),
      annotations: { title: "Pause, resume or renew my card", ...WRITE },
    },
    (args) =>
      respond("set_card_status", async () => {
        const data = await setCardStatus(ctx.deps, ctx.userId(), args.action);
        return {
          data,
          text: `Your card is now ${data.status} and expires ${data.expires_at.slice(0, 10)}.`,
        };
      }),
  );
}
