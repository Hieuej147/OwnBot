import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../client.ts";
import { botMcpServers, bots, mcpMemberCredentials, mcpServers, secrets, websiteLogins } from "../schema.ts";
import { actorAccessCondition } from "./actor-access.ts";
import { mcpAccessCondition } from "./host-access.ts";

export async function listVaultMetadata(db: Db, userId: string) {
  const ownedBot = and(eq(bots.userId, userId), isNull(bots.archivedAt), actorAccessCondition(userId));
  const grants = (serverId: typeof mcpServers.id) => sql<string[]>`array(
    select ${bots.id} from ${botMcpServers} join ${bots} on ${bots.id} = ${botMcpServers.botId} and ${bots.userId} = ${botMcpServers.userId}
    where ${botMcpServers.serverId} = ${serverId} and ${ownedBot} and ${mcpServers.enabled}
    order by ${bots.id}
  )`;
  const [ownBots, logins, configuredMcp, personalMcp] = await Promise.all([
    db.select({ id: bots.id, name: bots.name }).from(bots).where(ownedBot).orderBy(asc(bots.name)),
    db.select({ id: websiteLogins.id, name: websiteLogins.name, origin: websiteLogins.origin, fields: websiteLogins.fields,
      botId: websiteLogins.botId, createdAt: websiteLogins.createdAt, updatedAt: websiteLogins.updatedAt, lastUsedAt: websiteLogins.lastUsedAt,
    }).from(websiteLogins).innerJoin(bots, and(eq(bots.id, websiteLogins.botId), ownedBot))
      .where(eq(websiteLogins.userId, userId)).orderBy(asc(websiteLogins.name)),
    db.select({ id: secrets.id, name: secrets.name, createdAt: secrets.createdAt, updatedAt: secrets.updatedAt, lastUsedAt: secrets.lastUsedAt,
      serverId: mcpServers.id, serverName: mcpServers.name, botIds: grants(mcpServers.id),
    }).from(secrets).innerJoin(mcpServers, and(eq(mcpServers.secretId, secrets.id), eq(mcpServers.userId, userId)))
      .where(and(eq(secrets.userId, userId), actorAccessCondition(userId))).orderBy(asc(secrets.name), asc(mcpServers.name)),
    db.select({ id: mcpMemberCredentials.id, name: mcpServers.name, createdAt: mcpMemberCredentials.createdAt,
      lastUsedAt: mcpMemberCredentials.lastUsedAt, serverId: mcpServers.id, serverRevision: mcpServers.revision,
      enabled: mcpServers.enabled, botIds: grants(mcpServers.id),
    }).from(mcpMemberCredentials).innerJoin(mcpServers, eq(mcpServers.id, mcpMemberCredentials.serverId))
      .where(and(eq(mcpMemberCredentials.userId, userId), mcpAccessCondition(userId), actorAccessCondition(userId),
        sql`coalesce(${mcpServers.memberCredentialHeader}, ${mcpServers.secretHeader}) is not null`, isNotNull(mcpServers.endpoint)))
      .orderBy(asc(mcpServers.name)),
  ]);
  return { ownBots, logins, configuredMcp, personalMcp };
}
