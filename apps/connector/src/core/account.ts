import { events, users } from "@adjacent/db";
import { eq } from "drizzle-orm";
import type { Deps } from "../ports";
import { track } from "./shared";

/**
 * Removes the user and everything that references them. Cards, impressions,
 * intros and blocks cascade; event rows are kept with the user ID cleared so
 * aggregate counts survive.
 *
 * Sessions are revoked first. If that fails nothing is deleted and the user
 * can retry, which is better than deleted data behind tokens that still work.
 */
export async function deleteMyData(deps: Deps, userId: string): Promise<{ deleted: true }> {
  await deps.sessions.revokeAll(userId);
  await deps.db.update(events).set({ userId: null }).where(eq(events.userId, userId));
  await deps.db.delete(users).where(eq(users.id, userId));
  await track(deps, null, "user.deleted");
  return { deleted: true };
}
