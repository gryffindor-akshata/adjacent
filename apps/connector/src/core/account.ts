import { events, users } from "@adjacent/db";
import { eq } from "drizzle-orm";
import type { Deps } from "../ports";
import { track } from "./shared";

/**
 * Removes the user and everything that references them. Cards, impressions,
 * intros and blocks cascade; event rows are kept with the user ID cleared so
 * aggregate counts survive. OAuth grants are revoked by the caller (milestone 3).
 */
export async function deleteMyData(deps: Deps, userId: string): Promise<{ deleted: true }> {
  await deps.db.update(events).set({ userId: null }).where(eq(events.userId, userId));
  await deps.db.delete(users).where(eq(users.id, userId));
  await track(deps, null, "user.deleted");
  return { deleted: true };
}
