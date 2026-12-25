import { recordTaskThreadActivity } from "./task-activity.ts";
import { actorAccessCondition } from "./actor-access.ts";
import { and, eq, inArray, isNull, sql, type SQLWrapper } from "drizzle-orm";
import { SHARED_CLI_PROVIDERS, supportsSharedProvider, type BotAccessLevel, type ProviderId } from "@ownbot/contracts";
import { publishChanges, type Db, type DbTransaction } from "../client.ts";
import { bots, hostBotGrants, hostMcpGrants, hostMemberProviders, mcpServers, revokedAccess, threads, userRoles, users } from "../schema.ts";
import { threadChange } from "./thread-changes.ts";

function hasOwner() {
  return sql`exists (select 1 from ${userRoles} where ${userRoles.role} = 'owner')`;
}

function isManagerRole() {
  return sql`${userRoles.role} in ('owner', 'admin')`;
}

function hostRoleNotRevoked() {
  return sql`not exists (select 1 from ${revokedAccess} where ${revokedAccess.email} = lower(${users.email}))`;
}

function hasRole(userId: string | SQLWrapper, manage: boolean) {
  return sql`exists (
    select 1 from ${userRoles} join ${users} on ${users.id} = ${userRoles.userId}
    where ${userRoles.userId} = ${userId}
      ${manage ? sql`and ${isManagerRole()}` : sql``}
      and ${hostRoleNotRevoked()}
  )`;
}

export function hostManagerCondition(userId: string | SQLWrapper) {
  return sql`(${hasOwner()} and ${hasRole(userId, true)})`;
}

/** Hosted channel routes are manager-only. Standalone routes still use owner scope. */
export function channelReaderCondition(userId: string) {
  return and(actorAccessCondition(userId), sql`(not ${hasOwner()} or ${hasRole(userId, true)})`);
}

/** Standalone installations retain the existing owner-scoped bot hooks. */
export function botHookActorCondition(userId: string | SQLWrapper, botOwnerId: string | SQLWrapper = bots.userId) {
  return sql`(${hostManagerCondition(userId)} or (not ${hasOwner()} and ${botOwnerId} = ${userId} and ${actorAccessCondition(userId)}))`;
}

function hasBotGrant(userId: string | SQLWrapper, level: "chat" | "manage" = "chat") {
  return sql`exists (
    select 1 from ${hostBotGrants} where ${hostBotGrants.userId} = ${userId} and ${hostBotGrants.botId} = ${bots.id}
      ${level === "manage" ? sql`and ${hostBotGrants.level} = 'manage'` : sql``}
  )`;
}

export function botAccessCondition(userId: string | SQLWrapper, level: "chat" | "manage" = "chat") {
  return sql`(
    (${hasOwner()} and (
      ${hasRole(userId, true)}
      or (${hasRole(userId, false)} and (
        (${bots.memberPrivate} and ${bots.userId} = ${userId})
        or (not ${bots.memberPrivate} and ${hasBotGrant(userId, level)})
      ))
    ))
    or (not ${hasOwner()} and ${bots.userId} = ${userId} and ${actorAccessCondition(userId)})
  )`;
}

/** Find the audience for the requested bots using the same rules as botAccessCondition. */
export async function publishBotChanges(
  tx: DbTransaction, botIds: readonly string[], options: { also?: readonly string[]; includeArchived?: boolean } = {},
): Promise<void> {
  const recipients = botIds.length ? await tx.execute<{ userId: string }>(sql`
    with selected_bots as (
      select ${bots.id}, ${bots.userId}, ${bots.memberPrivate}
      from ${bots}
      where ${and(inArray(bots.id, [...new Set(botIds)]), options.includeArchived ? undefined : isNull(bots.archivedAt))}
    )
    select selected_bots.user_id as "userId"
    from selected_bots
    where (${hasOwner()} and selected_bots.member_private and ${hasRole(sql`selected_bots.user_id`, false)})
       or (not ${hasOwner()} and ${actorAccessCondition(sql`selected_bots.user_id`)})
    union
    select ${hostBotGrants.userId}
    from selected_bots
    join ${hostBotGrants} on ${hostBotGrants.botId} = selected_bots.id
    where ${hasOwner()} and not selected_bots.member_private and ${hasRole(hostBotGrants.userId, false)}
    union
    select ${userRoles.userId}
    from ${userRoles} join ${users} on ${users.id} = ${userRoles.userId}
    where ${hasOwner()} and exists (select 1 from selected_bots)
      and ${isManagerRole()} and ${hostRoleNotRevoked()}
  `) : [];
  await publishChanges(tx, [{ userIds: [...recipients.map(({ userId }) => userId), ...(options.also ?? [])], change: { topic: "bots" } }]);
}

export async function publishThreadBotChange(tx: DbTransaction, scope: { userId: string; threadId: string }): Promise<void> {
  const [thread] = await tx.select({ id: threads.id, userId: threads.userId, botId: threads.botId }).from(threads)
    .where(and(eq(threads.id, scope.threadId), eq(threads.userId, scope.userId)));
  if (thread) {
    await publishBotChanges(tx, [thread.botId]);
    await publishChanges(tx, [threadChange(thread)]);
    await recordTaskThreadActivity(tx, scope);
  }
}

export function visibleBotLevel(userId: string) {
  return sql<Exclude<BotAccessLevel, "none">>`case when ${botAccessCondition(userId, "manage")} then 'manage' else 'chat' end`;
}

export function mcpAccessCondition(userId: string) {
  return sql`(
    (${hasOwner()} and (
      ${hasRole(userId, true)}
      or (${hasRole(userId, false)} and exists (
        select 1 from ${hostMcpGrants} where ${hostMcpGrants.userId} = ${userId} and ${hostMcpGrants.serverId} = ${mcpServers.id}
      ))
    ))
    or (not ${hasOwner()} and ${mcpServers.userId} = ${userId} and ${actorAccessCondition(userId)})
  )`;
}

/** A person's permission to use the bot, independently of the bot's configuration owner. */
export async function getAccessibleBot(db: Db | DbTransaction, scope: { userId: string; botId: string }, level?: "manage") {
  const [bot] = await db.select().from(bots).where(and(eq(bots.id, scope.botId), botAccessCondition(scope.userId, level)));
  return bot;
}

export async function hasMemberProvider(db: Db | DbTransaction, provider: ProviderId, lock?: "share") {
  if (!supportsSharedProvider(provider)) return false;
  const query = db.select().from(hostMemberProviders).where(eq(hostMemberProviders.provider, provider));
  const [row] = await (lock ? query.for(lock) : query);
  return row !== undefined;
}

function privateBotProviderAllowed() {
  return sql`${inArray(bots.provider, SHARED_CLI_PROVIDERS)} and exists (
    select 1 from ${hostMemberProviders} where ${hostMemberProviders.provider} = ${bots.provider}
  )`;
}

export async function hasSharedCliAccess(db: Db | DbTransaction, scope: { userId: string; botId: string }) {
  const [bot] = await db.select({ id: bots.id }).from(bots).where(and(
    eq(bots.id, scope.botId), inArray(bots.provider, SHARED_CLI_PROVIDERS), isNull(bots.archivedAt),
    hasOwner(), botAccessCondition(scope.userId),
    sql`case when ${bots.memberPrivate} then ${privateBotProviderAllowed()}
      else ${hasRole(scope.userId, true)} or ${hasBotGrant(scope.userId)} end`,
  ));
  return bot !== undefined;
}

export function activeBotAccessCondition(userId: string) {
  return and(isNull(bots.archivedAt), botAccessCondition(userId), sql`(not ${bots.memberPrivate} or ${privateBotProviderAllowed()})`);
}

export async function hasActiveBotAccess(db: Db | DbTransaction, scope: { userId: string; botId: string }) {
  const [bot] = await db.select({ id: bots.id }).from(bots).where(and(
    eq(bots.id, scope.botId), activeBotAccessCondition(scope.userId),
  ));
  return bot !== undefined;
}
