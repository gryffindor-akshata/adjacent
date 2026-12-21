import { type Db, users } from "@adjacent/db";
import { eq } from "drizzle-orm";
import { type GoogleIdentity, SignInError } from "../auth/google";
import { uuidv7 } from "../ids";
import { sanitiseName } from "../safety/validate";

export interface UserStore {
  /** Creates the user on first sign-in, refreshes name and email afterwards. */
  upsertFromGoogle(identity: GoogleIdentity): Promise<{ id: string }>;
}

export function createUserStore(db: Db, now: () => Date): UserStore {
  return {
    async upsertFromGoogle(identity) {
      const email = identity.email.trim().toLowerCase();
      const firstName = sanitiseName(
        identity.givenName ?? identity.name?.split(/\s+/)[0],
        "Founder",
      );
      const fullName = sanitiseName(identity.name ?? identity.givenName, firstName);

      const [existing] = await db
        .select()
        .from(users)
        .where(eq(users.googleSub, identity.sub))
        .limit(1);
      try {
        if (existing) {
          await db
            .update(users)
            .set({ email, firstName, fullName })
            .where(eq(users.id, existing.id));
          return { id: existing.id };
        }
        const id = uuidv7(now().getTime());
        await db
          .insert(users)
          .values({ id, googleSub: identity.sub, email, firstName, fullName, createdAt: now() });
        return { id };
      } catch (error) {
        // The only constraint a well-formed row can hit is the unique email:
        // the address already belongs to a different Google account here.
        const [clash] = await db
          .select({ sub: users.googleSub })
          .from(users)
          .where(eq(users.email, email))
          .limit(1);
        if (clash && clash.sub !== identity.sub) {
          throw new SignInError(
            "That email address is already linked to a different Google account. Sign in with the account you used before.",
          );
        }
        // Two first sign-ins raced: the other one created the row.
        const [winner] = await db
          .select()
          .from(users)
          .where(eq(users.googleSub, identity.sub))
          .limit(1);
        if (winner) return { id: winner.id };
        throw error;
      }
    },
  };
}
