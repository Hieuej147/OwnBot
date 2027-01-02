import type { UserRole } from "@ownbot/contracts";
import { DEV_USER_ID, getHostOwnerId, getUserEmail, rolesForUser, type Db } from "@ownbot/db";

/**
 * Resolves the host owner for provider administration and unrestricted CLI runs.
 * Legacy accounts retain the configured owner check while the host is being bootstrapped.
 */
export function createHostOwnerCheck(db: Db, settings: { singleUser: boolean; ownerEmail: string | undefined }) {
  const ownerEmail = settings.ownerEmail?.trim().toLowerCase();
  return async (actorId: string, actor?: {
    id: string; email: string; role: UserRole; hostOwnerId: string | null;
  }): Promise<boolean> => {
    const snapshot = actor?.id === actorId ? actor : undefined;
    const ownerId = snapshot ? snapshot.hostOwnerId : await getHostOwnerId(db);
    if (ownerId) return ownerId === actorId;
    if (actorId === DEV_USER_ID) return settings.singleUser;
    if (!ownerEmail) return false;
    if (snapshot) return snapshot.email.toLowerCase() === ownerEmail && snapshot.role === "admin";
    const email = await getUserEmail(db, actorId);
    return email?.toLowerCase() === ownerEmail && (await rolesForUser(db, actorId)).includes("admin");
  };
}

/** The same settings read from the environment, for processes that do not parse the sign-in configuration. */
export function hostOwnerSettings(env: Record<string, string | undefined> = process.env) {
  return {
    singleUser: env.OWNBOT_SINGLE_USER === "true",
    ownerEmail: env.INITIAL_ADMIN_EMAILS?.split(",").map((entry) => entry.trim()).find(Boolean),
  };
}
