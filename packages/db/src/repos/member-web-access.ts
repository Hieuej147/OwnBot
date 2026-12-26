import { and, eq, exists, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { Db, DbTransaction } from "../client.ts";
import { botComputers, bots, memberWebAccessSettings, userRoles, users } from "../schema.ts";
import { getHostOwnerId, getUserRole, recordAuthEvent } from "./auth.ts";
import { actorAccessCondition, hasActorAccess } from "./actor-access.ts";
import { invalidateBotComputers } from "./bot-computers.ts";
import { publishBotChanges } from "./host-access.ts";

export async function getAllMembersWebAccess(db: Db | DbTransaction): Promise<boolean> {
  const [setting] = await db.select({ allowed: memberWebAccessSettings.allowed }).from(memberWebAccessSettings)
    .where(eq(memberWebAccessSettings.singleton, true));
  return setting?.allowed ?? false;
}

export async function getMemberWebAccess(db: Db | DbTransaction, userId: string): Promise<boolean> {
  const [member] = await db.select({
    allowed: sql<boolean>`coalesce(${users.memberWebAccessOverride}, (
      select ${memberWebAccessSettings.allowed} from ${memberWebAccessSettings} where ${memberWebAccessSettings.singleton}
    ), false)`,
  }).from(users).innerJoin(userRoles, eq(userRoles.userId, users.id))
    .where(and(eq(users.id, userId), ne(userRoles.role, "owner"), actorAccessCondition(userId)));
  return member?.allowed ?? false;
}

/** Serialize grant changes against per-bot Web access updates. Locks are released before supervisor calls. */
export async function lockMemberWebAccess(tx: DbTransaction, access: "read" | "write") {
  const lock = access === "read" ? sql`pg_advisory_xact_lock_shared` : sql`pg_advisory_xact_lock`;
  await tx.execute(sql`select ${lock}(hashtext('ownbot.member-web-access'))`);
}

export async function changeMemberWebAccess(db: Db, ownerId: string, allowed: boolean, userId?: string) {
  return db.transaction(async (tx) => {
    await lockMemberWebAccess(tx, "write");
    if (await getHostOwnerId(tx) !== ownerId) return "forbidden" as const;
    if (userId) {
      const role = await getUserRole(tx, userId);
      if (!role || role === "owner" || (allowed && !await hasActorAccess(tx, userId))) return "not_found" as const;
      await tx.update(users).set({ memberWebAccessOverride: allowed }).where(eq(users.id, userId));
    } else {
      await tx.insert(memberWebAccessSettings).values({ allowed })
        .onConflictDoUpdate({ target: memberWebAccessSettings.singleton, set: { allowed } });
      await tx.update(users).set({ memberWebAccessOverride: null })
        .where(and(ne(users.id, ownerId), isNotNull(users.memberWebAccessOverride)));
    }

    await recordAuthEvent(tx, {
      type: allowed ? "person.web_access_granted" : "person.web_access_revoked",
      userId: ownerId,
      ...(userId ? { personId: userId } : { reason: "all_members" }),
    });
    if (allowed) return [];

    const scope = userId ? eq(bots.userId, userId) : ne(bots.userId, ownerId);
    const closed = await tx.update(bots).set({ webAccess: false, updatedAt: new Date() })
      .where(and(scope, eq(bots.memberPrivate, true), eq(bots.webAccess, true)))
      .returning({ botId: bots.id });
    for (let start = 0; start < closed.length; start += 500) {
      const botIds = closed.slice(start, start + 500).map(({ botId }) => botId);
      await invalidateBotComputers(tx, and(inArray(botComputers.botId, botIds), exists(
        tx.select({ id: bots.id }).from(bots)
          .where(and(eq(bots.id, botComputers.botId), eq(bots.userId, botComputers.userId))),
      ))!);
      await publishBotChanges(tx, botIds);
    }

    // A repeated revoke also retries generations the supervisor could not stop last time.
    return tx.select({ userId: botComputers.userId, botId: botComputers.botId, revokeGeneration: botComputers.generation })
      .from(botComputers).innerJoin(bots, and(eq(botComputers.botId, bots.id), eq(botComputers.userId, bots.userId)))
      .where(and(scope, eq(bots.memberPrivate, true), eq(bots.webAccess, false), eq(botComputers.revocationPending, true)));
  });
}
