import { lockActorAccess } from "./actor-access.ts";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import {
  MCP_SERVERS_PER_USER_MAX,
  MCP_TRANSPORTS,
  MCP_TOOL_PREFIX,
  type McpCredentialStatus,
  type McpTransport,
  PolicyRuleMatchSchema,
} from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { type BotMcpServerRow, type McpServerRow, botMcpServers, bots, mcpMemberCredentials, mcpServers, policyRules, secrets, userRoles, users } from "../schema.ts";
import { activeBotAccessCondition, hostManagerCondition, mcpAccessCondition } from "./host-access.ts";
import { getHostOwnerId } from "./auth.ts";
import { insertAuditEvent } from "./audit.ts";

/**
 * The audit row of an owner's Test connection, which no policy decides. Metadata only: never the
 * endpoint, the secret or anything the server sent. `outcome` is "ok" or a fixed failure code.
 */
export async function auditMcpConnectionTest(db: Db, input: { userId: string; serverId: string; secretUsed: boolean; outcome: string }): Promise<void> {
  await insertAuditEvent(db, {
    userId: input.userId,
    botId: null,
    threadId: null,
    runId: null,
    toolCallId: null,
    initiatorKind: "person",
    eventType: "mcp.connection_tested",
    action: "mcp.connection_test",
    intent: "fetch",
    target: { serverId: input.serverId, secretUsed: String(input.secretUsed), outcome: input.outcome },
    decision: "allow",
    decisionSource: "user_request",
    ruleId: null,
    ruleLabel: null,
    carriedOut: true,
    decidedEventId: null,
    errorName: null,
  });
}

export interface McpServerFields {
  name: string;
  transport: McpTransport;
  endpoint: string;
  enabled: boolean;
  /** Set or null together (mcp_servers_secret_pair_check). */
  secretId: string | null;
  secretHeader: string | null;
  memberCredentialHeader?: string | null;
}

export type CreateMcpServerResult = { status: "created"; server: McpServerRow } | { status: "limit" | "slug_taken" | "secret_not_found" };

const remoteTransport = inArray(mcpServers.transport, MCP_TRANSPORTS);

type CredentialScope = { userId: string; serverId: string };
type CredentialVersion = CredentialScope & { id: string };

const personalHeader = (row: Pick<McpServerRow, "memberCredentialHeader" | "secretHeader">) =>
  row.memberCredentialHeader ?? row.secretHeader;
const hasPersonalHeader = sql`coalesce(${mcpServers.memberCredentialHeader}, ${mcpServers.secretHeader}) is not null`;
const ownerCredentialAvailable = sql<boolean>`${mcpServers.shareOwnerCredential} and exists (
  select 1 from ${userRoles} where ${userRoles.userId} = ${mcpServers.userId} and ${userRoles.role} = 'owner'
)`;

function credentialScope({ userId, serverId }: CredentialScope) {
  return and(eq(mcpMemberCredentials.userId, userId), eq(mcpMemberCredentials.serverId, serverId));
}

function credentialJoin(userId: string) {
  return and(eq(mcpMemberCredentials.userId, userId), eq(mcpMemberCredentials.serverId, mcpServers.id));
}

function credentialStatusQuery(db: Db, userId: string) {
  return db.select({
    serverId: mcpServers.id,
    serverRevision: mcpServers.revision,
    name: mcpServers.name,
    enabled: mcpServers.enabled,
    connected: sql<boolean>`${mcpMemberCredentials.id} is not null`,
    configuredCredentialAvailable: sql<boolean>`${ownerCredentialAvailable}
      or (${mcpServers.userId} = ${userId} and ${mcpServers.secretId} is not null)`,
  }).from(mcpServers).leftJoin(mcpMemberCredentials, credentialJoin(userId));
}

export async function listMcpCredentialStatuses(db: Db, userId: string): Promise<McpCredentialStatus[]> {
  return credentialStatusQuery(db, userId)
    .where(and(mcpAccessCondition(userId), remoteTransport, hasPersonalHeader))
    .orderBy(asc(mcpServers.name), asc(mcpServers.id));
}

export async function getMcpCredentialStatus(db: Db, { userId, serverId }: CredentialScope): Promise<McpCredentialStatus | undefined> {
  const [status] = await credentialStatusQuery(db, userId)
    .where(and(eq(mcpServers.id, serverId), mcpAccessCondition(userId), remoteTransport, hasPersonalHeader));
  return status;
}

async function auditCredentialChange(
  tx: DbTransaction,
  { userId, serverId, action }: CredentialScope & { action: "connect" | "disconnect" | "share" | "unshare" | "reset" },
): Promise<void> {
  await insertAuditEvent(tx, {
    userId, botId: null, threadId: null, runId: null, toolCallId: null,
    initiatorKind: "person", eventType: "mcp.credential_changed", action: `mcp.credential.${action}`,
    intent: "write", target: { serverId }, decision: "allow", decisionSource: "user_request",
    ruleId: null, ruleLabel: null, carriedOut: true, decidedEventId: null, errorName: null,
  });
}

export async function connectMcpCredential(db: Db, input: CredentialVersion & { ciphertext: string; serverRevision: number }): Promise<boolean> {
  const { userId, serverId, id, ciphertext, serverRevision } = input;
  return db.transaction(async (tx) => {
    // Serialize with membership grant changes, then hold the server's current endpoint and header.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("no key update");
    const [server] = await tx.select({ id: mcpServers.id }).from(mcpServers)
      .where(and(eq(mcpServers.id, serverId), eq(mcpServers.revision, serverRevision),
        mcpAccessCondition(userId), remoteTransport, hasPersonalHeader))
      .for("share");
    if (!server) return false;
    await tx.insert(mcpMemberCredentials).values({ userId, serverId, id, ciphertext, createdAt: new Date() }).onConflictDoUpdate({
      target: [mcpMemberCredentials.userId, mcpMemberCredentials.serverId], set: { id, ciphertext },
    });
    await auditCredentialChange(tx, { userId, serverId, action: "connect" });
    return true;
  });
}

export async function disconnectMcpCredential(db: Db, scope: CredentialScope): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, scope.userId)).for("no key update");
    const [removed] = await tx.delete(mcpMemberCredentials)
      .where(and(credentialScope(scope), sql`exists (
        select 1 from ${mcpServers} where ${mcpServers.id} = ${scope.serverId}
          and ${mcpAccessCondition(scope.userId)} and ${remoteTransport}
      )`))
      .returning({ id: mcpMemberCredentials.id });
    if (!removed) return false;
    await auditCredentialChange(tx, { ...scope, action: "disconnect" });
    return true;
  });
}

export async function getMcpCredentialCiphertext(db: Db, scope: CredentialVersion): Promise<string | undefined> {
  const [row] = await db.select({ ciphertext: mcpMemberCredentials.ciphertext }).from(mcpMemberCredentials)
    .innerJoin(mcpServers, eq(mcpServers.id, mcpMemberCredentials.serverId))
    .where(and(credentialScope(scope), eq(mcpMemberCredentials.id, scope.id), mcpAccessCondition(scope.userId), remoteTransport));
  return row?.ciphertext;
}

export async function recordMcpCredentialUse(db: Db, scope: CredentialVersion) {
  await db.update(mcpMemberCredentials).set({ lastUsedAt: new Date() })
    .where(and(credentialScope(scope), eq(mcpMemberCredentials.id, scope.id)));
}

const serverAskMatch = (slug: string) => PolicyRuleMatchSchema.parse({ servers: [slug] });

/**
 * Whether the secret is this user's, held so it cannot be deleted before the reference commits. Waits
 * for a rotation in progress: a server moving to a secret then reads the value that rotation stored.
 */
async function holdSecret(tx: DbTransaction, input: { userId: string; secretId: string }): Promise<boolean> {
  const [secret] = await tx
    .select({ id: secrets.id })
    .from(secrets)
    .where(and(eq(secrets.id, input.secretId), eq(secrets.userId, input.userId)))
    .for("share");
  return secret !== undefined;
}

/**
 * Stores a server; its tools run as the person's Approvals decide (GOV1: no rule is added). The user
 * row is locked, so concurrent creates cannot pass the limit; the writes commit together or not at all.
 */
export async function createMcpServer(
  db: Db,
  input: McpServerFields & { userId: string; slug: string },
): Promise<CreateMcpServerResult> {
  return db.transaction(async (tx) => {
    const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).for("update");
    if (!user) throw new Error(`user ${input.userId} does not exist`);
    const [count] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(mcpServers)
      .where(and(eq(mcpServers.userId, input.userId), remoteTransport));
    if (count!.total >= MCP_SERVERS_PER_USER_MAX) return { status: "limit" };
    if (input.secretId && !(await holdSecret(tx, { userId: input.userId, secretId: input.secretId }))) return { status: "secret_not_found" };
    const [server] = await tx
      .insert(mcpServers)
      .values(input)
      .onConflictDoNothing({ target: [mcpServers.userId, mcpServers.slug] })
      .returning();
    if (!server) return { status: "slug_taken" };
    return { status: "created", server };
  });
}

export async function listMcpServers(db: Db, scope: { userId: string }): Promise<McpServerRow[]> {
  return db.select().from(mcpServers).where(and(mcpAccessCondition(scope.userId), remoteTransport)).orderBy(asc(mcpServers.slug));
}

export async function getMcpServerForUser(db: Db, scope: { userId: string; serverId: string }): Promise<McpServerRow | undefined> {
  const [server] = await db
    .select()
    .from(mcpServers)
    .where(and(eq(mcpServers.id, scope.serverId), mcpAccessCondition(scope.userId), remoteTransport));
  return server;
}

/**
 * "Always allow" of this server's tools, for every bot: what a person allowed was the server as it
 * was, and a later server under this slug or at another endpoint must ask again. Deny rules stay.
 * The prefix names this server alone: no slug contains "__" or ends in "_".
 */
async function removeServerAllowRules(tx: DbTransaction, input: { userId: string; slug: string }): Promise<void> {
  const prefix = `${MCP_TOOL_PREFIX}${input.slug}__`;
  await tx
    .delete(policyRules)
    .where(
      and(
        eq(policyRules.userId, input.userId),
        eq(policyRules.effect, "allow"),
        sql`starts_with(${policyRules.match}->'tools'->>0, ${prefix})`,
        sql`${policyRules.match}->'tools'->>1 is null`,
      ),
    );
}

/**
 * Applies the fields that differ and counts one revision; a request that changes nothing leaves the
 * row as it is. A change of target (endpoint, transport) or of what is sent to it (secret, header)
 * ends the "Always allow" rules. Undefined when the user has no such server or no such secret.
 */
export async function updateMcpServer(
  db: Db,
  input: { userId: string; serverId: string; actorId?: string; fields: Partial<McpServerFields> & { shareOwnerCredential?: boolean } },
): Promise<McpServerRow | undefined> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(mcpServers)
      .where(and(eq(mcpServers.id, input.serverId), eq(mcpServers.userId, input.userId), remoteTransport))
      .for("update");
    if (!current) return undefined;
    const { shareOwnerCredential, ...fields } = input.fields;
    const changes = Object.fromEntries(
      Object.entries(fields).filter(([key, value]) => value !== undefined && current[key as keyof McpServerFields] !== value),
    ) as Partial<McpServerFields>;
    const targetChanged = "endpoint" in changes || "transport" in changes;
    const credentialChanged = targetChanged || "secretId" in changes || "secretHeader" in changes || "memberCredentialHeader" in changes;
    const next = { ...current, ...changes };
    const actorId = input.actorId ?? input.userId;
    if (shareOwnerCredential !== undefined && (await getHostOwnerId(tx)) !== actorId) return undefined;
    if (shareOwnerCredential && (current.userId !== actorId || !next.secretId)) return undefined;
    const shared = shareOwnerCredential ?? (!credentialChanged && current.shareOwnerCredential);
    if (Object.keys(changes).length === 0 && shared === current.shareOwnerCredential) return current;
    if (changes.secretId && !(await holdSecret(tx, { userId: input.userId, secretId: changes.secretId }))) return undefined;
    if (credentialChanged || shared !== current.shareOwnerCredential) {
      await removeServerAllowRules(tx, { userId: input.userId, slug: current.slug });
    }
    if (targetChanged || personalHeader(current)?.toLowerCase() !== personalHeader(next)?.toLowerCase()) {
      const removed = await tx.delete(mcpMemberCredentials).where(eq(mcpMemberCredentials.serverId, current.id))
        .returning({ serverId: mcpMemberCredentials.serverId });
      if (removed.length) await auditCredentialChange(tx, { userId: actorId, serverId: current.id, action: "reset" });
    }
    if (shared !== current.shareOwnerCredential) {
      await auditCredentialChange(tx, { userId: actorId, serverId: current.id, action: shared ? "share" : "unshare" });
    }
    const [updated] = await tx
      .update(mcpServers)
      .set({ ...changes, shareOwnerCredential: shared, revision: current.revision + 1, updatedAt: new Date() })
      .where(and(eq(mcpServers.id, input.serverId), eq(mcpServers.userId, input.userId)))
      .returning();
    return updated;
  });
}

/** Removes a server, its grants (cascade) and the rules made for it; false when the user has none such. */
export async function deleteMcpServer(db: Db, input: { userId: string; serverId: string }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [deleted] = await tx
      .delete(mcpServers)
      .where(and(eq(mcpServers.id, input.serverId), eq(mcpServers.userId, input.userId)))
      .returning({ slug: mcpServers.slug });
    if (!deleted) return false;
    await removeServerAllowRules(tx, { userId: input.userId, slug: deleted.slug });
    await tx
      .delete(policyRules)
      .where(
        and(
          eq(policyRules.userId, input.userId),
          eq(policyRules.effect, "ask"),
          sql`${policyRules.botId} is null`,
          sql`${policyRules.match} = ${JSON.stringify(serverAskMatch(deleted.slug))}::jsonb`,
        ),
      );
    return true;
  });
}

export async function listBotMcpGrants(db: Db, scope: { userId: string; botId: string; visibleTo?: string }): Promise<BotMcpServerRow[]> {
  return db
    .select({ userId: botMcpServers.userId, botId: botMcpServers.botId, serverId: botMcpServers.serverId,
      allowAllTools: botMcpServers.allowAllTools, allowedTools: botMcpServers.allowedTools,
      createdAt: botMcpServers.createdAt, updatedAt: botMcpServers.updatedAt })
    .from(botMcpServers)
    .innerJoin(mcpServers, eq(mcpServers.id, botMcpServers.serverId))
    .where(and(eq(botMcpServers.userId, scope.userId), eq(botMcpServers.botId, scope.botId),
      scope.visibleTo === undefined ? undefined : and(mcpAccessCondition(scope.visibleTo), eq(mcpServers.enabled, true), remoteTransport)))
    .orderBy(asc(botMcpServers.createdAt), asc(botMcpServers.serverId));
}

export type PutBotMcpGrantResult =
  | { status: "ok"; grant: BotMcpServerRow }
  | { status: "bot_not_found" | "bot_archived" | "server_not_found" | "slug_taken" };

/** Sets what one bot of the user may use of one server of the user. */
export async function putBotMcpGrant(
  db: Db,
  input: { actorId?: string; userId: string; botId: string; serverId: string; allowAllTools: boolean; allowedTools: string[] },
): Promise<PutBotMcpGrantResult> {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, input.userId) || (input.actorId && input.actorId !== input.userId && !await lockActorAccess(tx, input.actorId))) return { status: "bot_not_found" };
    const [bot] = await tx
      .select({ archivedAt: bots.archivedAt })
      .from(bots)
      .where(and(eq(bots.id, input.botId), eq(bots.userId, input.userId)))
      .for("update");
    if (!bot) return { status: "bot_not_found" };
    if (bot.archivedAt) return { status: "bot_archived" };
    const [server] = await tx
      .select({ id: mcpServers.id, slug: mcpServers.slug })
      .from(mcpServers)
      .where(and(eq(mcpServers.id, input.serverId), mcpAccessCondition(input.actorId ?? input.userId), remoteTransport))
      .for("update");
    if (!server) return { status: "server_not_found" };
    // The slug forms part of the tool name. Two host servers with the same slug cannot serve this bot.
    const [collision] = await tx.select({ id: mcpServers.id }).from(botMcpServers)
      .innerJoin(mcpServers, eq(mcpServers.id, botMcpServers.serverId))
      .where(and(eq(botMcpServers.botId, input.botId), eq(mcpServers.slug, server.slug), ne(mcpServers.id, server.id)))
      .limit(1);
    if (collision) return { status: "slug_taken" };
    const { actorId: _actorId, allowAllTools, allowedTools, ...scope } = input;
    const [grant] = await tx
      .insert(botMcpServers)
      .values({ ...scope, allowAllTools, allowedTools })
      .onConflictDoUpdate({
        target: [botMcpServers.botId, botMcpServers.serverId],
        set: { allowAllTools, allowedTools, updatedAt: new Date() },
      })
      .returning();
    return { status: "ok", grant: grant! };
  });
}

export async function deleteBotMcpGrant(db: Db, input: { userId: string; botId: string; serverId: string }): Promise<boolean> {
  const deleted = await db
    .delete(botMcpServers)
    .where(
      and(
        eq(botMcpServers.userId, input.userId),
        eq(botMcpServers.botId, input.botId),
        eq(botMcpServers.serverId, input.serverId),
      ),
    )
    .returning({ serverId: botMcpServers.serverId });
  return deleted.length > 0;
}

export interface GrantedMcpServer {
  id: string;
  slug: string;
  transport: McpTransport;
  endpoint: string;
  revision: number;
  /** The server's own tool names; null: every tool it lists. */
  allowedTools: string[] | null;
  /** Reference only. The value is read on the request path. */
  secret: ({ userId: string; id: string; header: string } & ({ kind?: undefined } | { kind: "member" })) | null;
}

const runtimeColumns = {
  id: mcpServers.id,
  slug: mcpServers.slug,
  transport: mcpServers.transport,
  endpoint: mcpServers.endpoint,
  revision: mcpServers.revision,
  userId: mcpServers.userId,
  secretId: mcpServers.secretId,
  secretHeader: mcpServers.secretHeader,
  memberCredentialHeader: mcpServers.memberCredentialHeader,
  memberCredentialId: mcpMemberCredentials.id,
  ownerCredentialAvailable,
};

function resolveMcpServer(
  row: Pick<McpServerRow, "id" | "slug" | "transport" | "endpoint" | "revision" | "userId" | "secretId" | "secretHeader" | "memberCredentialHeader"> &
    { memberCredentialId: string | null; ownerCredentialAvailable: boolean },
  userId: string,
  access: { actorCredentials: boolean; sharedCredential: boolean },
  allowedTools: string[] | null,
): GrantedMcpServer | undefined {
  const { id, slug, transport, endpoint, revision } = row;
  if (transport === "retired_stdio" || endpoint === null) return undefined;
  const header = personalHeader(row);
  let secret: GrantedMcpServer["secret"] = null;
  if (access.actorCredentials && row.memberCredentialId && header) {
    secret = { userId, id: row.memberCredentialId, header, kind: "member" };
  } else if (row.secretId && row.secretHeader && (
    (access.actorCredentials && row.userId === userId) || (access.sharedCredential && row.ownerCredentialAvailable)
  )) {
    secret = { userId: row.userId, id: row.secretId, header: row.secretHeader };
  } else if (header) {
    return undefined;
  }
  return { id, slug, transport, endpoint, revision, allowedTools, secret };
}

export async function getMcpConnectionTestServer(db: Db, { userId, serverId }: CredentialScope) {
  const [row] = await db.select(runtimeColumns).from(mcpServers)
    .leftJoin(mcpMemberCredentials, credentialJoin(userId))
    .where(and(eq(mcpServers.id, serverId), mcpAccessCondition(userId), remoteTransport));
  if (!row) return undefined;
  return { configured: resolveMcpServer(row, userId, { actorCredentials: true, sharedCredential: true }, null) };
}

/** The current grants, bot restrictions and actor credential apply at discovery and again at each call. */
export async function listGrantedMcpServers(
  db: Db, scope: { userId: string; botId: string; restricted?: boolean },
): Promise<GrantedMcpServer[]> {
  const rows = await db
    .select({
      ...runtimeColumns,
      allowAllTools: botMcpServers.allowAllTools,
      allowedTools: botMcpServers.allowedTools,
      restricted: sql<boolean>`${bots.memberPrivate} or ${bots.memberEdited}`,
      manager: sql<boolean>`${hostManagerCondition(scope.userId)}`,
    })
    .from(botMcpServers)
    .innerJoin(mcpServers, eq(mcpServers.id, botMcpServers.serverId))
    .innerJoin(bots, eq(bots.id, botMcpServers.botId))
    .leftJoin(mcpMemberCredentials, credentialJoin(scope.userId))
    .where(and(
      eq(botMcpServers.botId, scope.botId), activeBotAccessCondition(scope.userId), mcpAccessCondition(scope.userId),
      eq(mcpServers.enabled, true), remoteTransport,
    ))
    .orderBy(asc(mcpServers.slug));
  return rows.flatMap((row) => {
    const restricted = scope.restricted === true || row.restricted;
    const server = resolveMcpServer(row, scope.userId, {
      actorCredentials: !restricted || !row.manager,
      sharedCredential: !restricted,
    }, row.allowAllTools ? null : row.allowedTools);
    return server ? [server] : [];
  });
}
