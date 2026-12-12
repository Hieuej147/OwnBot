import { actorAccessCondition, lockActorAccess } from "./actor-access.ts";
import { and, asc, desc, eq, gt, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { COMPOSIO_TOOL_PREFIX, type ConnectorId } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { type BotConnectionGrantRow, type ConnectionRow, botConnectionGrants, bots, connectionConnectStates, connections, policyRules, users } from "../schema.ts";
import { insertAuditEvent } from "./audit.ts";

/**
 * What stays per connector: where its tools' names start and the audit names. Tool names, policy keys
 * and audit targets name where a tool comes from (as MCP's servers do), so a new connector adds an
 * entry here.
 */
const CONNECTOR_POLICY: Readonly<Record<ConnectorId, {
  toolPrefix: string;
  audit: { eventType: "composio.connection_changed"; connect: string; revoke: string; target(row: ConnectionRow): Record<string, string> };
}>> = {
  composio: {
    toolPrefix: COMPOSIO_TOOL_PREFIX,
    audit: {
      eventType: "composio.connection_changed",
      connect: "composio.connect",
      revoke: "composio.revoke",
      target: (row) => ({ composioToolkit: row.app, connectionId: row.id, connectionRevision: String(row.revision) }),
    },
  },
};

type App = { connectorId: ConnectorId; app: string };
const expired = (userId: string) => and(eq(connectionConnectStates.userId, userId), lte(connectionConnectStates.expiresAt, sql`now()`));

/** Stores an open flow, dropping this user's expired ones; the clock is the database's. */
export async function createConnectState(
  db: Db,
  input: App & { userId: string; stateHash: string; redirectUrl: string; ttlMs: number },
): Promise<{ expiresAt: Date } | undefined> {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, input.userId)) return undefined;
    await tx.delete(connectionConnectStates).where(expired(input.userId));
    const [row] = await tx
      .insert(connectionConnectStates)
      .values({
        userId: input.userId,
        connectorId: input.connectorId,
        app: input.app,
        stateHash: input.stateHash,
        redirectUrl: input.redirectUrl,
        expiresAt: sql`now() + ${input.ttlMs} * interval '1 millisecond'`,
      })
      .returning({ expiresAt: connectionConnectStates.expiresAt });
    return row!;
  });
}

const openState = (input: { userId: string; stateHash: string }) =>
  and(
    eq(connectionConnectStates.stateHash, input.stateHash),
    eq(connectionConnectStates.userId, input.userId),
    actorAccessCondition(input.userId),
    isNull(connectionConnectStates.usedAt),
    gt(connectionConnectStates.expiresAt, sql`now()`),
  );

/** The flow's link and seconds left, while it is this user's, unused and unexpired. Does not use it up. */
export async function getOpenConnectState(
  db: Db,
  input: { userId: string; stateHash: string },
): Promise<{ redirectUrl: string; secondsLeft: number } | undefined> {
  const [row] = await db
    .select({
      redirectUrl: connectionConnectStates.redirectUrl,
      secondsLeft: sql<number>`ceil(extract(epoch from ${connectionConnectStates.expiresAt} - now()))::int`,
    })
    .from(connectionConnectStates)
    .where(openState(input));
  return row?.redirectUrl ? { redirectUrl: row.redirectUrl, secondsLeft: row.secondsLeft } : undefined;
}

/** A reconcile flow: open, this user's and this app's (no state: verifier rows always have one). */
const openPending = (input: App & { userId: string }) =>
  and(
    eq(connectionConnectStates.userId, input.userId),
    eq(connectionConnectStates.connectorId, input.connectorId),
    eq(connectionConnectStates.app, input.app),
    isNull(connectionConnectStates.stateHash),
    isNull(connectionConnectStates.usedAt),
    gt(connectionConnectStates.expiresAt, sql`now()`),
  );

/**
 * Opens a reconcile flow for one app, replacing the app's open one, so the newest begin sets the time an
 * account must be newer than. One open flow per user and app is the database's rule (a partial unique
 * index): concurrent begins upsert the same row, and the last one wins. The replaced flow gets a new id,
 * so a check that read the old one can no longer claim it. Expired flows of the user go first.
 */
export async function createPendingConnect(
  db: Db,
  input: App & { userId: string; ttlMs: number },
): Promise<{ id: string; createdAt: Date; expiresAt: Date } | undefined> {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, input.userId)) return undefined;
    await tx.delete(connectionConnectStates).where(expired(input.userId));
    const expiresAt = sql`now() + ${input.ttlMs} * interval '1 millisecond'`;
    const [row] = await tx
      .insert(connectionConnectStates)
      .values({ userId: input.userId, connectorId: input.connectorId, app: input.app, stateHash: null, redirectUrl: null, expiresAt })
      .onConflictDoUpdate({
        target: [connectionConnectStates.userId, connectionConnectStates.connectorId, connectionConnectStates.app],
        targetWhere: sql`${connectionConnectStates.stateHash} is null and ${connectionConnectStates.usedAt} is null`,
        set: { id: sql`gen_random_uuid()`, createdAt: sql`now()`, expiresAt },
      })
      .returning({ id: connectionConnectStates.id, createdAt: connectionConnectStates.createdAt, expiresAt: connectionConnectStates.expiresAt });
    return row!;
  });
}

/** Drops a reconcile flow whose begin failed, so that nothing shows as pending. */
export async function deletePendingConnect(db: Db, input: { userId: string; id: string }): Promise<void> {
  await db
    .delete(connectionConnectStates)
    .where(and(eq(connectionConnectStates.id, input.id), eq(connectionConnectStates.userId, input.userId), isNull(connectionConnectStates.stateHash)));
}

/** The app's open reconcile flow of this user, if any. */
export async function getOpenPendingConnect(db: Db, input: App & { userId: string }): Promise<{ id: string; createdAt: Date } | undefined> {
  const [row] = await db
    .select({ id: connectionConnectStates.id, createdAt: connectionConnectStates.createdAt })
    .from(connectionConnectStates)
    .where(openPending(input))
    .orderBy(desc(connectionConnectStates.createdAt))
    .limit(1);
  return row;
}

/** Uses a reconcile flow up, atomically, while it is still open: of concurrent checks, one links. */
export async function claimPendingConnect(db: Db, input: App & { userId: string; id: string }): Promise<boolean> {
  const claimed = await db
    .update(connectionConnectStates)
    .set({ usedAt: sql`now()` })
    .where(and(eq(connectionConnectStates.id, input.id), openPending(input), actorAccessCondition(input.userId)))
    .returning({ id: connectionConnectStates.id });
  return claimed.length === 1;
}

/** Uses a flow up, atomically: of any number of callbacks, one gets its app. */
export async function claimConnectState(db: Db, input: { userId: string; stateHash: string }): Promise<(App & { id: string }) | undefined> {
  const [row] = await db
    .update(connectionConnectStates)
    .set({ usedAt: sql`now()`, redirectUrl: null })
    .where(openState(input))
    .returning({ id: connectionConnectStates.id, connectorId: connectionConnectStates.connectorId, app: connectionConnectStates.app });
  return row;
}

/** "Always allow" of this app's tools, for every bot: a person allowed them on that account. Deny rules stay. */
async function removeAppAllowRules(tx: DbTransaction, input: App & { userId: string }): Promise<void> {
  const prefix = `${CONNECTOR_POLICY[input.connectorId].toolPrefix}${input.app}__`;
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

async function auditConnectionChange(tx: DbTransaction, change: "connect" | "revoke", row: ConnectionRow): Promise<void> {
  const audit = CONNECTOR_POLICY[row.connectorId].audit;
  await insertAuditEvent(tx, {
    userId: row.userId,
    botId: null,
    threadId: null,
    runId: null,
    toolCallId: null,
    initiatorKind: "person",
    eventType: audit.eventType,
    action: audit[change],
    intent: "write",
    target: audit.target(row),
    decision: "allow",
    decisionSource: "user_request",
    ruleId: null,
    ruleLabel: null,
    carriedOut: true,
    decidedEventId: null,
    errorName: null,
  });
}

/**
 * Stores a completed connection; its tools run as the person's Approvals decide (GOV1: no rule is added). Another
 * account in the same row counts a revision and ends "Always allow"; `replacedAccountId` is the account
 * the caller then deletes at the connector. The user row is locked: one connect per user at a time.
 */
export async function saveConnection(
  db: Db,
  input: App & { userId: string; externalAccountId: string; flowId: string },
): Promise<{ connection: ConnectionRow; replacedAccountId: string | null } | undefined> {
  return db.transaction(async (tx) => {
    const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).for("update");
    if (!user || !await lockActorAccess(tx, input.userId)) return undefined;
    const [flow] = await tx.select({ id: connectionConnectStates.id }).from(connectionConnectStates).where(and(
      eq(connectionConnectStates.id, input.flowId), eq(connectionConnectStates.userId, input.userId),
      eq(connectionConnectStates.connectorId, input.connectorId), eq(connectionConnectStates.app, input.app),
      isNotNull(connectionConnectStates.usedAt),
    ));
    if (!flow) return undefined;
    const [current] = await tx
      .select()
      .from(connections)
      .where(and(eq(connections.userId, input.userId), eq(connections.connectorId, input.connectorId), eq(connections.app, input.app)));
    if (current?.status === "active" && current.externalAccountId === input.externalAccountId) {
      return { connection: current, replacedAccountId: null };
    }
    let connection: ConnectionRow;
    if (current) {
      await removeAppAllowRules(tx, input);
      const [updated] = await tx
        .update(connections)
        .set({ externalAccountId: input.externalAccountId, status: "active", revision: current.revision + 1, updatedAt: new Date() })
        .where(eq(connections.id, current.id))
        .returning();
      connection = updated!;
    } else {
      const { userId, connectorId, app, externalAccountId } = input;
      const [inserted] = await tx.insert(connections).values({ userId, connectorId, app, externalAccountId, status: "active" }).returning();
      connection = inserted!;
    }
    await auditConnectionChange(tx, "connect", connection);
    return { connection, replacedAccountId: current?.externalAccountId ?? null };
  });
}

/**
 * Ends a connection here, before the connector is told, so that no call can start from now on: counts a
 * revision (an approval waiting for this one is refused), removes the bots' grants and "Always allow".
 * A revoked row is returned as it is, so that a failed delete at the connector can be tried again.
 */
export async function revokeConnection(db: Db, input: { userId: string; connectionId: string }): Promise<ConnectionRow | undefined> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(connections)
      .where(and(eq(connections.id, input.connectionId), eq(connections.userId, input.userId)))
      .for("update");
    if (!current || current.status === "revoked") return current;
    await removeAppAllowRules(tx, { userId: input.userId, connectorId: current.connectorId, app: current.app });
    await tx
      .delete(botConnectionGrants)
      .where(and(eq(botConnectionGrants.userId, input.userId), eq(botConnectionGrants.connectionId, current.id)));
    const [revoked] = await tx
      .update(connections)
      .set({ status: "revoked", revision: current.revision + 1, updatedAt: new Date() })
      .where(eq(connections.id, current.id))
      .returning();
    await auditConnectionChange(tx, "revoke", revoked!);
    return revoked;
  });
}

/** The connector deleted the account: a revoked row no longer holds it. A row connected again in between is left alone. */
export async function forgetRevokedAccount(db: Db, input: { userId: string; connectionId: string }): Promise<void> {
  await db
    .update(connections)
    .set({ externalAccountId: null })
    .where(and(eq(connections.id, input.connectionId), eq(connections.userId, input.userId), eq(connections.status, "revoked")));
}

export async function listConnections(db: Db, scope: { userId: string; connectorId?: ConnectorId }): Promise<ConnectionRow[]> {
  return db
    .select()
    .from(connections)
    .where(and(eq(connections.userId, scope.userId), scope.connectorId ? eq(connections.connectorId, scope.connectorId) : undefined))
    .orderBy(asc(connections.connectorId), asc(connections.app));
}

export async function listPendingApps(db: Db, scope: { userId: string; connectorId: ConnectorId }): Promise<string[]> {
  const rows = await db.selectDistinct({ app: connectionConnectStates.app }).from(connectionConnectStates)
    .where(and(eq(connectionConnectStates.userId, scope.userId), eq(connectionConnectStates.connectorId, scope.connectorId), isNull(connectionConnectStates.usedAt), gt(connectionConnectStates.expiresAt, sql`now()`)));
  return rows.map((row) => row.app);
}

export async function listBotConnectionGrants(db: Db, scope: { userId: string; botId: string }): Promise<BotConnectionGrantRow[]> {
  return db
    .select()
    .from(botConnectionGrants)
    .where(and(eq(botConnectionGrants.userId, scope.userId), eq(botConnectionGrants.botId, scope.botId)))
    .orderBy(asc(botConnectionGrants.createdAt), asc(botConnectionGrants.connectionId));
}

export type PutBotConnectionGrantResult =
  | { status: "ok"; grant: BotConnectionGrantRow }
  | { status: "bot_not_found" | "bot_archived" | "connection_not_found" };

/** Sets what one bot of the user may use of one active connection of the user. */
export async function putBotConnectionGrant(
  db: Db,
  input: { userId: string; botId: string; connectionId: string; allowAllTools: boolean; allowedTools: string[] },
): Promise<PutBotConnectionGrantResult> {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, input.userId)) return { status: "bot_not_found" };
    const [bot] = await tx
      .select({ archivedAt: bots.archivedAt })
      .from(bots)
      .where(and(eq(bots.id, input.botId), eq(bots.userId, input.userId)))
      .for("update");
    if (!bot) return { status: "bot_not_found" };
    if (bot.archivedAt) return { status: "bot_archived" };
    const [connection] = await tx
      .select({ id: connections.id })
      .from(connections)
      .where(and(eq(connections.id, input.connectionId), eq(connections.userId, input.userId), eq(connections.status, "active")))
      .for("update");
    if (!connection) return { status: "connection_not_found" };
    const { allowAllTools, allowedTools } = input;
    const [grant] = await tx
      .insert(botConnectionGrants)
      .values(input)
      .onConflictDoUpdate({ target: [botConnectionGrants.botId, botConnectionGrants.connectionId], set: { allowAllTools, allowedTools, updatedAt: new Date() } })
      .returning();
    return { status: "ok", grant: grant! };
  });
}

export async function deleteBotConnectionGrant(db: Db, input: { userId: string; botId: string; connectionId: string }): Promise<boolean> {
  const deleted = await db
    .delete(botConnectionGrants)
    .where(and(eq(botConnectionGrants.userId, input.userId), eq(botConnectionGrants.botId, input.botId), eq(botConnectionGrants.connectionId, input.connectionId)))
    .returning({ connectionId: botConnectionGrants.connectionId });
  return deleted.length > 0;
}

export interface GrantedConnection {
  id: string;
  app: string;
  revision: number;
  externalAccountId: string;
  /** The connector's tool slugs; null: every tool of the app. */
  allowedTools: string[] | null;
}

/** One connector's active connections one bot of the user is granted now: read for each discovery and each call. */
export async function listGrantedConnections(db: Db, scope: { userId: string; botId: string; connectorId: ConnectorId }): Promise<GrantedConnection[]> {
  const rows = await db
    .select({
      id: connections.id,
      app: connections.app,
      revision: connections.revision,
      externalAccountId: connections.externalAccountId,
      allowAllTools: botConnectionGrants.allowAllTools,
      allowedTools: botConnectionGrants.allowedTools,
    })
    .from(botConnectionGrants)
    .innerJoin(connections, and(eq(connections.id, botConnectionGrants.connectionId), eq(connections.userId, botConnectionGrants.userId)))
    .where(and(eq(botConnectionGrants.userId, scope.userId), eq(botConnectionGrants.botId, scope.botId), eq(connections.connectorId, scope.connectorId), eq(connections.status, "active")))
    .orderBy(asc(connections.app));
  return rows.map(({ allowAllTools, allowedTools, externalAccountId, ...connection }) => ({
    ...connection,
    // The status check keeps this set on an active row.
    externalAccountId: externalAccountId!,
    allowedTools: allowAllTools ? null : allowedTools,
  }));
}
