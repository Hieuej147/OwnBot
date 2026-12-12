import { and, asc, eq, getTableColumns, gt, inArray, isNotNull, isNull, or, sql, TransactionRollbackError } from "drizzle-orm";
import { REQUEST_SECRET_TOOL } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { apiKeyBots, apiKeys, bots, routineTasks, runInterrupts, runs, threads } from "../schema.ts";
import { actorAccessCondition, lockActorAccess } from "./actor-access.ts";
import { insertAuditEvent } from "./audit.ts";
import { settleInterruptInTransaction } from "./interrupts.ts";
import { createRun, transitionRun } from "./runs.ts";
import { storeExecutionIntent } from "./execution-intents.ts";

type Owner = { userId: string };
type BotScope = Owner & { botId: string };
type KeyScope = Owner & { id: string; revision: number };
type Row = typeof apiKeys.$inferSelect;
type NewKey = Omit<Row, "createdAt" | "lastUsedAt" | "revision">;
const { ciphertext: _ciphertext, ...metadata } = getTableColumns(apiKeys);
const owner = ({ userId }: Owner) => eq(apiKeys.userId, userId);
const key = (scope: Owner & { id: string }) => and(owner(scope), eq(apiKeys.id, scope.id));
const version = (scope: KeyScope) => and(key(scope), eq(apiKeys.revision, scope.revision));
const activeBot = ({ userId, botId }: BotScope) => and(eq(bots.id, botId), eq(bots.userId, userId), isNull(bots.archivedAt));
const botGrant = ({ userId, botId }: BotScope) => sql`exists (
  select 1 from ${apiKeyBots} join ${bots} on ${activeBot({ userId, botId })}
  where ${apiKeyBots.keyId} = ${apiKeys.id} and ${apiKeyBots.userId} = ${userId} and ${apiKeyBots.botId} = ${botId}
)`;

async function audit(tx: DbTransaction, row: Pick<Row, "userId" | "id" | "name">, change: "create" | "update" | "delete") {
  await insertAuditEvent(tx, {
    userId: row.userId, initiatorKind: "person", eventType: "secret.changed", action: `api_key.${change}`,
    intent: "write", target: { secretId: row.id, secretName: row.name },
    decision: "allow", decisionSource: "user_request", carriedOut: true,
  });
}

export async function ownsApiKeyBot(db: Db, scope: BotScope) {
  const [row] = await db.select({ id: bots.id }).from(bots).where(and(activeBot(scope), actorAccessCondition(scope.userId)));
  return Boolean(row);
}

export async function findApiKey(db: Db, scope: BotScope, name: string) {
  const [row] = await db.select(metadata).from(apiKeys)
    .where(and(owner(scope), eq(apiKeys.name, name), botGrant(scope), actorAccessCondition(scope.userId)));
  return row;
}

export async function isApiKeyNameTaken(db: Db, scope: Owner, name: string) {
  const [row] = await db.select({ id: apiKeys.id }).from(apiKeys)
    .where(and(owner(scope), eq(apiKeys.name, name), actorAccessCondition(scope.userId)));
  return Boolean(row);
}

export const listBotApiKeys = (db: Db, scope: BotScope) => db.select({ name: apiKeys.name, origin: apiKeys.origin, auth: apiKeys.auth })
  .from(apiKeys).where(and(owner(scope), botGrant(scope), actorAccessCondition(scope.userId))).orderBy(asc(apiKeys.name));

export const listApiKeys = (db: Db, scope: Owner) => db.select({ ...metadata,
  botIds: sql<string[]>`array(select ${apiKeyBots.botId} from ${apiKeyBots}
    where ${apiKeyBots.keyId} = ${apiKeys.id} and ${apiKeyBots.userId} = ${apiKeys.userId} order by ${apiKeyBots.botId})`,
}).from(apiKeys).where(and(owner(scope), actorAccessCondition(scope.userId))).orderBy(asc(apiKeys.name));

export async function getApiKey(db: Db, scope: Owner & { id: string }) {
  const [row] = await db.select(metadata).from(apiKeys).where(and(key(scope), actorAccessCondition(scope.userId)));
  return row;
}

async function saveRequestedApiKey(tx: DbTransaction, scope: BotScope, row: NewKey, previous?: { id: string; revision: number }) {
  const [bot] = await tx.select({ id: bots.id }).from(bots).where(activeBot(scope)).for("update");
  if (!bot) return false;
  if (previous) {
    const [updated] = await tx.update(apiKeys).set({ ciphertext: row.ciphertext, revision: sql`${apiKeys.revision} + 1` })
      .where(and(version({ ...scope, ...previous }), botGrant(scope))).returning(metadata);
    if (!updated) return false;
    await audit(tx, updated, "update");
    return true;
  }
  const [created] = await tx.insert(apiKeys).values(row).onConflictDoNothing().returning(metadata);
  if (!created) return false;
  await tx.insert(apiKeyBots).values({ ...scope, keyId: row.id });
  await audit(tx, created, "create");
  return true;
}

function pendingSecretRequests(db: Db | DbTransaction, userId: string, interruptId?: string) {
  return db.select({ id: runInterrupts.id, runId: runInterrupts.runId, botId: bots.id, botName: bots.name,
    threadId: threads.id, toolCallId: runInterrupts.toolCallId, prompt: runInterrupts.secretPrompt, run: runs,
  }).from(runInterrupts)
    .innerJoin(threads, and(eq(threads.id, runInterrupts.threadId), eq(threads.userId, userId), isNull(threads.archivedAt)))
    .innerJoin(bots, and(eq(bots.id, threads.botId), eq(bots.id, runInterrupts.botId), eq(bots.userId, userId), isNull(bots.archivedAt)))
    .innerJoin(runs, and(eq(runs.id, runInterrupts.runId), eq(runs.threadId, threads.id), isNull(runs.stopRequestedAt),
      or(eq(runs.status, "waiting_input"), and(eq(runs.status, "running"),
        or(isNull(runs.leaseOwner), gt(runs.leaseUntil, sql`clock_timestamp()`))))))
    .where(and(eq(runInterrupts.userId, userId), eq(runInterrupts.kind, "question"), eq(runInterrupts.status, "pending"),
      gt(runInterrupts.expiresAt, sql`clock_timestamp()`), isNotNull(runInterrupts.secretPrompt), actorAccessCondition(userId),
      interruptId ? eq(runInterrupts.id, interruptId) : undefined));
}

export const listSecretRequests = (db: Db, userId: string) => pendingSecretRequests(db, userId).orderBy(asc(runInterrupts.createdAt));

export async function getSecretRequest(db: Db, userId: string, interruptId: string) {
  const [row] = await pendingSecretRequests(db, userId, interruptId);
  return row;
}

export async function answerSecretRequest(db: Db, scope: Owner & { interruptId: string; threadId: string }, row?: NewKey) {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, scope.userId)) return false;
    const [thread] = await tx.select({ id: threads.id }).from(threads)
      .where(and(eq(threads.id, scope.threadId), eq(threads.userId, scope.userId), isNull(threads.archivedAt))).for("update");
    if (!thread) return false;
    const [request] = await pendingSecretRequests(tx, scope.userId, scope.interruptId).for("update", { of: runs });
    if (!request?.prompt || request.threadId !== thread.id) return false;
    const answer = { status: row ? "saved" as const : "skipped" as const };
    const snapshot = request.run.status === "waiting_input" ? request.run.executionIntent : null;
    if (request.run.status === "waiting_input" && !snapshot) return false;
    const continuation = snapshot ? await createRun(tx, { threadId: thread.id, initiator: request.run.initiator,
      ...(request.run.taskId ? { taskId: request.run.taskId } : {}),
    }) : undefined;
    const settled = await settleInterruptInTransaction(tx, { ...scope, to: "resolved", resolvedByRunId: continuation?.id ?? request.runId, answer });
    if (!settled.ok && continuation) tx.rollback();
    if (!settled.ok) return false;
    if (row && !await saveRequestedApiKey(tx, { userId: scope.userId, botId: request.botId }, row, request.prompt.previous)) {
      tx.rollback();
    }
    await insertAuditEvent(tx, {
      userId: scope.userId, threadId: thread.id, botId: request.botId, runId: request.runId, toolCallId: request.toolCallId,
      eventType: "question.answered", initiatorKind: "person", action: REQUEST_SECRET_TOOL, intent: "read", target: {},
      decision: "observed", decisionSource: "user_request", reason: answer.status, carriedOut: false,
    });
    if (continuation && snapshot) {
      const active = await transitionRun(tx, { threadId: thread.id, runId: request.runId, from: ["waiting_input"], to: "completed", finishedAt: new Date() });
      if (!active.ok) tx.rollback();
      if (request.run.taskId) await tx.update(routineTasks).set({ status: "queued" }).where(and(
        eq(routineTasks.id, request.run.taskId), eq(routineTasks.userId, scope.userId), eq(routineTasks.threadId, thread.id),
      ));
      await storeExecutionIntent(tx, { userId: scope.userId, threadId: thread.id, runId: continuation.id }, {
        version: 1, bot: snapshot.bot, initiator: snapshot.initiator, thinkingLevel: snapshot.thinkingLevel,
        untrustedPayload: snapshot.untrustedPayload,
        continuesRoutine: snapshot.continuesRoutine, webChat: snapshot.webChat, userMessages: [], admitted: false,
        resume: null, remote: [], resumed: [], vaultResult: { name: request.prompt.name, status: answer.status },
      });
    }
    return true;
  }).catch((error: unknown) => {
    if (error instanceof TransactionRollbackError) return false;
    throw error;
  });
}

export async function updateApiKey(db: Db, scope: KeyScope, changes: { ciphertext?: string; botIds?: string[] }) {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, scope.userId)) return false;
    const botIds = changes.botIds && [...new Set(changes.botIds)].sort();
    if (botIds?.length) {
      const owned = await tx.select({ id: bots.id }).from(bots)
        .where(and(eq(bots.userId, scope.userId), inArray(bots.id, botIds), isNull(bots.archivedAt))).orderBy(asc(bots.id)).for("update");
      if (owned.length !== botIds.length) return false;
    }
    const [row] = await tx.update(apiKeys).set({ ciphertext: changes.ciphertext, revision: sql`${apiKeys.revision} + 1` })
      .where(version(scope)).returning(metadata);
    if (!row) return false;
    if (botIds) {
      await tx.delete(apiKeyBots).where(and(eq(apiKeyBots.keyId, scope.id), eq(apiKeyBots.userId, scope.userId)));
      if (botIds.length) await tx.insert(apiKeyBots).values(botIds.map((botId) => ({ keyId: scope.id, userId: scope.userId, botId })));
    }
    await audit(tx, row, "update");
    return true;
  });
}

export async function removeApiKey(db: Db, scope: KeyScope, bot?: BotScope) {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, scope.userId)) return false;
    const [row] = await tx.delete(apiKeys).where(and(version(scope), bot ? botGrant(bot) : undefined)).returning(metadata);
    if (!row) return false;
    if (!bot) await audit(tx, row, "delete");
    return true;
  });
}

export async function acquireApiKey(db: Db, scope: KeyScope & BotScope) {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, scope.userId)) return;
    const [row] = await tx.select().from(apiKeys).where(and(version(scope), botGrant(scope))).for("share");
    return row;
  });
}

export async function recordApiKeyUse(db: Db, scope: Owner & { id: string }) {
  await db.update(apiKeys).set({ lastUsedAt: sql`clock_timestamp()` }).where(key(scope));
}

/** The bot loses its keys. A key goes with it only when no other bot may use that key. */
export async function archiveBotApiKeys(tx: DbTransaction, scope: BotScope) {
  const granted = sql`exists (select 1 from ${apiKeyBots} where ${apiKeyBots.keyId} = ${apiKeys.id}
    and ${apiKeyBots.botId} = ${scope.botId} and ${apiKeyBots.userId} = ${scope.userId})`;
  const affected = await tx.update(apiKeys).set({ revision: sql`${apiKeys.revision} + 1` })
    .where(and(owner(scope), or(eq(apiKeys.botId, scope.botId), granted))).returning({ id: apiKeys.id });
  if (!affected.length) return;
  await tx.delete(apiKeyBots).where(and(eq(apiKeyBots.userId, scope.userId), eq(apiKeyBots.botId, scope.botId)));
  await tx.delete(apiKeys).where(and(owner(scope), inArray(apiKeys.id, affected.map(({ id }) => id)),
    sql`not exists (select 1 from ${apiKeyBots} where ${apiKeyBots.keyId} = ${apiKeys.id})`));
}
