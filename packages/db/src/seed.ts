import { and, eq, ne, notExists, sql } from "drizzle-orm";
import type { Db, DbTransaction } from "./client.ts";
import { DEV_USER_EMAIL, DEV_USER_ID } from "./dev-identity.ts";
import { claimHostOwner, getHostOwnerId, lockHostOwner, normalizeEmail } from "./repos/auth.ts";
import { ensureDefaultPolicy } from "./repos/policy.ts";
import { accounts, hostDeviceKeys, sessions, userRoles, users } from "./schema.ts";

export { DEV_USER_EMAIL, DEV_USER_ID } from "./dev-identity.ts";

async function hostHasIdentity(db: DbTransaction): Promise<boolean> {
  const [account] = await db.select({ id: accounts.id }).from(accounts).limit(1);
  return account !== undefined;
}

async function localOwnerHasIdentity(db: Db | DbTransaction): Promise<boolean> {
  const [account] = await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.userId, DEV_USER_ID)).limit(1);
  return account !== undefined;
}

/** Initialize the fixed actor before serving requests, following OpenBot (MIT, © 2026 CopilotKit). */
export async function ensureSingleUser(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    await lockHostOwner(tx);
    const ownerId = await getHostOwnerId(tx);
    if ((ownerId && ownerId !== DEV_USER_ID) || await hostHasIdentity(tx)) {
      throw new Error("This host has a signed-in owner. Restore its identity provider configuration.");
    }
    await tx.insert(users).values({ id: DEV_USER_ID, email: DEV_USER_EMAIL })
      .onConflictDoUpdate({ target: users.id, set: { email: DEV_USER_EMAIL, emailVerified: false, updatedAt: new Date() } });
    await claimHostOwner(tx, DEV_USER_ID);
  });
  await ensureDefaultPolicy(db, { userId: DEV_USER_ID });
}

/**
 * Prepare the existing local owner for the first OAuth callback. Better Auth matches this email
 * to the same UUID, so threads, computer workspaces and audit keep the original actor.
 */
export async function prepareLocalOwnerSignIn(db: Db, configuredEmail: string): Promise<void> {
  const email = normalizeEmail(configuredEmail);
  if (email === DEV_USER_EMAIL) throw new Error("INITIAL_ADMIN_EMAILS must name a real identity provider address.");
  await db.transaction(async (tx) => {
    await lockHostOwner(tx);
    const ownerId = await getHostOwnerId(tx);
    if (ownerId && ownerId !== DEV_USER_ID) return;
    const [dev] = await tx.select({ email: users.email }).from(users).where(eq(users.id, DEV_USER_ID)).for("update");
    if (!dev || await localOwnerHasIdentity(tx)) return;
    // A legacy deployment that was already using OAuth takes the regular owner bootstrap path.
    if (!ownerId && await hostHasIdentity(tx)) return;
    const [conflict] = await tx.select({ id: users.id }).from(users)
      .where(and(sql`lower(${users.email}) = ${email}`, ne(users.id, DEV_USER_ID))).limit(1);
    if (conflict) throw new Error("The bootstrap email belongs to another user. Set INITIAL_ADMIN_EMAILS to a different verified address for the local owner.");

    await claimHostOwner(tx, DEV_USER_ID);
    await tx.update(users).set({ email, emailVerified: false, updatedAt: new Date() }).where(eq(users.id, DEV_USER_ID));
    await tx.delete(sessions).where(eq(sessions.userId, DEV_USER_ID));
    await tx.delete(hostDeviceKeys).where(eq(hostDeviceKeys.userId, DEV_USER_ID));
  });
}

/** Allow account linking only for the prepared, still unclaimed local owner. */
export async function canLinkLocalOwner(db: Db | DbTransaction, email: string): Promise<boolean> {
  const [owner] = await db.select({ id: users.id }).from(users)
    .innerJoin(userRoles, eq(userRoles.userId, users.id))
    .where(and(eq(users.id, DEV_USER_ID), eq(users.email, normalizeEmail(email)), eq(userRoles.role, "owner"),
      notExists(db.select({ id: accounts.id }).from(accounts).where(eq(accounts.userId, DEV_USER_ID)))));
  return !!owner;
}

/** A process started in local mode retires its anonymous guard once the host switches modes. */
export async function isLocalOwnerEnabled(db: Db | DbTransaction): Promise<boolean> {
  return canLinkLocalOwner(db, DEV_USER_EMAIL);
}
