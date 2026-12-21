import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { deleteMyData } from "../../core/account";
import { reportCard } from "../../core/reports";
import { respond, type ToolContext } from "../result";
import { DESTRUCTIVE, WRITE } from "../schemas";

export function registerAccountTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "report_card",
    {
      title: "Report a card",
      description:
        "Report a card as spam, abusive or not from a founder, and stop seeing that person. Use a match_id or an intro_id.",
      inputSchema: z.object({
        match_id: z.string().optional(),
        intro_id: z.string().optional(),
        reason: z.enum(["spam", "abuse", "not_founder", "other"]),
        details: z.string().max(500).optional(),
      }),
      outputSchema: z.object({ reported: z.literal(true) }),
      annotations: { title: "Report a card", ...WRITE },
    },
    (args) =>
      respond("report_card", async () => ({
        data: await reportCard(ctx.deps, ctx.userId(), args),
        text: "Reported. You will no longer see each other.",
      })),
  );

  server.registerTool(
    "delete_my_data",
    {
      title: "Delete my account and data",
      description:
        "Permanently delete the caller's account, card and introductions. This cannot be undone. Confirm with the user before calling.",
      inputSchema: z.object({
        confirm: z.literal("DELETE").describe('Must be the string "DELETE".'),
      }),
      outputSchema: z.object({ deleted: z.literal(true) }),
      annotations: { title: "Delete my account and data", ...DESTRUCTIVE },
    },
    () =>
      respond("delete_my_data", async () => ({
        data: await deleteMyData(ctx.deps, ctx.userId()),
        text: "Your account, card and introductions have been deleted.",
      })),
  );
}
