import { type AnyColumn, and, asc, desc, eq, getTableColumns, inArray, isNull, ne, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { A2UI_ACTION_MESSAGE_PREFIX, PROVIDER_RUN_ERROR_MESSAGES, REMOTE_MODEL_ERROR_MESSAGES, PROVIDER_RETRY_EVENT, RUN_HANDOFF_TOOLS, type AvatarConfig, type BotRunActivity, type MemoryReviewInterval, type ProviderId, type RuntimeKind, type ThinkingLevel } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { auditEvents, botDeliveries, bots, events, hostBotGrants, messageSearchText, messages, notSetupMessage, runs, schedules, tasks, threads, type Bot } from "../schema.ts";
import { botAccessCondition, hasActiveBotAccess, hostManagerCondition, publishBotChanges, visibleBotLevel } from "./host-access.ts";
import { channelThreadGuard } from "./threads.ts";
import { hasBotMemoryEmbeddings, stageBotMemorySync } from "./bot-memory-embeddings.ts";
import { insertAuditEvent } from "./audit.ts";
import { pauseRoutines } from "./routine-pauses.ts";
import { cancelTaskContinuations } from "./task-continuations.ts";
import { publishThreadChangesWhere, publishThreadVisibilityChanges } from "./thread-changes.ts";
import { archiveBotApiKeys } from "./api-keys.ts";
import { getHostOwnerId } from "./auth.ts";
import { unreadThread } from "./thread-read-state.ts";

export interface BotFields {
  name: string;
  title: string;
  description: string;
  instructions: string;
  color: string;
  /** null → derived from the bot id (resolveAvatar). */
  avatar: AvatarConfig | null;
  modelId: string | null;
  thinkingLevel: ThinkingLevel | null;
  reasoningDisplay: "on" | "off";
  richUi: "auto" | "off";
  remoteFilesInPages: boolean;
  busyMessageMode: "queue" | "steer" | null;
  voice: string | null;
  runtimeKind: RuntimeKind;
  /** Set exactly when runtimeKind is "agui_remote" (bots_runtime_endpoint_check); written with it. */
  runtimeEndpointUrl: string | null;
  /** The owner's secret and the header it is sent on, both or neither; only for agui_remote. */
  runtimeSecretId: string | null;
  runtimeSecretHeader: string | null;
  provider: ProviderId | null;
  pinned: boolean;
  position: number;
  memoryLimit: number;
  memoryReviewInterval: MemoryReviewInterval;
}

export async function createBot(
  db: Db | DbTransaction,
  input: { userId: string; memberPrivate?: boolean } & Pick<BotFields, "name"> & Partial<BotFields>,
): Promise<Bot> {
  const { userId, memberPrivate, ...fields } = input;
  const hostOwner = await getHostOwnerId(db);
  const privateWorkspace = memberPrivate === true || (hostOwner !== undefined && hostOwner !== userId);
  const [bot] = await db
    .insert(bots)
    .values({ userId, ...fields, memberPrivate: privateWorkspace, webAccess: !privateWorkspace })
    .returning();
  return bot!;
}

/** Non-archived bots of the user: pinned first, then by position. */
export async function listBots(db: Db, input: { userId: string }) {
  return db
    .select({ ...getTableColumns(bots), accessLevel: visibleBotLevel(input.userId) })
    .from(bots)
    .where(and(botAccessCondition(input.userId), isNull(bots.archivedAt)))
    .orderBy(desc(bots.pinned), asc(bots.position), asc(bots.createdAt));
}

/** How much of the latest message is read for a preview; the caller shortens it further. */
const ACTIVITY_TEXT_MAX_CHARS = 1_000;
// The preview must validate the whole action, including its context and escaped label.
const ACTIVITY_ACTION_MAX_CHARS = 64 * 1024;

interface BotActivity {
  botId: string;
  /** When the latest message of the bot's most recent chat was written; null without one. */
  lastMessageAt: Date | null;
  /** A bounded excerpt, or the full serialized A2UI action. Null without a message. */
  lastMessageText: string | null;
  unreadChats: number;
}

/**
 * For each non-archived bot of the user, the latest message of its most recently active
 * non-archived thread (the order of listThreadsForBot, so it is the chat the bot opens). A bot
 * with no such thread or no message has nulls. Both lateral lookups are index-ordered with
 * LIMIT 1 (threads_bot_id_idx, messages_thread_id_created_at_idx): no migration, no full scan
 * of a long chat.
 */
export async function listBotActivity(db: Db, input: { userId: string }): Promise<BotActivity[]> {
  const latestThread = db
    .select({ id: threads.id, resetSeq: threads.resetSeq })
    .from(threads)
    .where(
      // A group's execution thread is not one of the bot's chats: its group turns are not a preview.
      and(eq(threads.userId, input.userId), eq(threads.botId, bots.id), isNull(threads.archivedAt), channelThreadGuard()),
    )
    .orderBy(desc(threads.updatedAt), desc(threads.createdAt))
    .limit(1)
    .as("latest_thread");
  const text = messageSearchText(messages.content);
  const latestMessage = db
    .select({
      createdAt: messages.createdAt,
      text: sql<string>`left(${text}, case when starts_with(${text}, ${A2UI_ACTION_MESSAGE_PREFIX})
        then ${ACTIVITY_ACTION_MAX_CHARS}::integer else ${ACTIVITY_TEXT_MAX_CHARS}::integer end)`.as("text"),
    })
    .from(messages)
    // Reasoning is never a preview: it is not the conversation.
    // Nor is a setup message (a bot's welcome prompt): people never see it.
    .where(and(eq(messages.threadId, latestThread.id), eq(messages.contextSeq, latestThread.resetSeq),
      ne(messages.role, "reasoning"), notSetupMessage(messages.content)))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(1)
    .as("latest_message");

  const rows = await db
    .select({
      botId: bots.id,
      lastMessageAt: latestMessage.createdAt,
      lastMessageText: latestMessage.text,
      unreadChats: sql`(select count(*) from ${threads} where ${threads.userId} = ${input.userId}
        and ${threads.botId} = ${bots.id} and ${threads.archivedAt} is null and ${channelThreadGuard()} and ${unreadThread})`.mapWith(Number),
    })
    .from(bots)
    .leftJoinLateral(latestThread, sql`true`)
    .leftJoinLateral(latestMessage, sql`true`)
    .where(and(botAccessCondition(input.userId), isNull(bots.archivedAt)));
  return rows;
}

/** A chat's newest relevant run, for the avatars of the bot list. */
export interface ThreadRunActivityRow {
  botId: string;
  threadId: string;
  runId: string;
  createdAt: Date;
  /** Running with a current lease, or a local run. */
  active: boolean;
  /** Queued or leased and not started. */
  queued: boolean;
  /** Paused until the person answers or hands back the computer. */
  paused: boolean;
  hasParts: boolean;
  /** The provider's latest signal in the run is a retry. */
  retry: boolean;
  /** A tool that passes work on is open, or a message to a bot is undelivered. */
  handoff: boolean;
  /** The motion older clients read (BotRunActivity.running). */
  legacyRunning: BotRunActivity["running"];
  failure: BotRunActivity["lastFailure"];
  failedAt: Date | null;
  completedAt: Date | null;
}

/**
 * One row per chat of the caller (non-archived, visible bot) with open or recent runs: its open run,
 * else its newest run. Includes mailbox and channel execution threads. Recent means the last minute.
 */
export async function listThreadRunActivity(db: Db, { userId }: { userId: string }): Promise<ThreadRunActivityRow[]> {
  // Unleased local runs use status alone. A worker run is active only while its lease is current.
  const active = sql<boolean>`(${runs.status} = 'running' and ${runs.stopRequestedAt} is null
    and (${runs.leaseOwner} is null or ${runs.leaseUntil} > now()))`;
  const queued = sql<boolean>`(${runs.status} in ('queued', 'leased') and ${runs.stopRequestedAt} is null)`;
  const paused = sql<boolean>`(${runs.status} in ('waiting_input', 'waiting_takeover'))`;
  const open = sql`(${active} or ${queued} or ${paused})`;
  const recent = sql`now() - interval '1 minute'`;
  const candidates = (condition: ReturnType<typeof and>) => db.select({
    threadId: runs.threadId,
    runId: runs.id,
    status: runs.status,
    createdAt: runs.createdAt,
    finishedAt: runs.finishedAt,
    initiator: runs.initiator,
    taskId: runs.taskId,
    active: active.as("active"),
    queued: queued.as("queued"),
    paused: paused.as("paused"),
    open: open.as("is_open"),
  }).from(runs).where(and(eq(runs.threadId, threads.id), condition));
  // Each branch can use its own index range. Overlap is harmless when picking one row.
  const eligible = candidates(and(inArray(runs.status, ["running", "queued", "leased", "waiting_input", "waiting_takeover"]), open))
    .unionAll(candidates(sql`${runs.createdAt} > ${recent}`))
    .unionAll(candidates(sql`${runs.finishedAt} > ${recent}`))
    .as("eligible_run");
  const newest = db.select().from(eligible)
    .orderBy(desc(eligible.open), desc(eligible.createdAt), desc(eligible.runId))
    .limit(1).as("newest_run");
  const selectedRun = db.select({
    botId: threads.botId,
    threadId: newest.threadId,
    resetSeq: threads.resetSeq,
    runId: newest.runId,
    status: newest.status,
    createdAt: newest.createdAt,
    finishedAt: newest.finishedAt,
    initiator: newest.initiator,
    taskId: newest.taskId,
    active: newest.active,
    queued: newest.queued,
    paused: newest.paused,
  })
    .from(threads)
    .innerJoin(bots, eq(bots.id, threads.botId))
    .innerJoinLateral(newest, sql`true`)
    .where(and(eq(threads.userId, userId), isNull(threads.archivedAt),
      botAccessCondition(userId), isNull(bots.archivedAt)))
    .as("selected_run");

  const error = db.select({
    seq: events.seq,
    message: sql<string | null>`${events.payload} ->> 'message'`.as("message"),
  })
    .from(events)
    .where(and(eq(events.threadId, selectedRun.threadId), eq(events.runId, selectedRun.runId), eq(events.type, "RUN_ERROR")))
    .orderBy(desc(events.seq))
    .limit(1)
    .as("run_error");

  const ofRun = (table: { threadId: AnyColumn; runId: AnyColumn }) => and(eq(table.threadId, selectedRun.threadId), eq(table.runId, selectedRun.runId));
  const progress = alias(events, "progress_event");
  const call = alias(events, "handoff_call");
  const result = alias(events, "handoff_result");
  const delivering = sql<boolean>`exists (select 1 from ${botDeliveries}
    where ${botDeliveries.userId} = ${userId}
      and ${botDeliveries.senderBotId} = ${selectedRun.botId}
      and ${botDeliveries.sourceThreadId} = ${selectedRun.threadId}
      and ${botDeliveries.sourceRunId} = ${selectedRun.runId}
      and ${botDeliveries.originEffectId} is not null
      and ${botDeliveries.replyToMessageId} is null
      and ${botDeliveries.interruptedAt} is null
      and ${botDeliveries.status} in ('queued', 'admitted'))`;
  const handoffCall = db.select({ seq: call.seq }).from(call).where(and(ofRun(call), eq(call.type, "TOOL_CALL_START"),
    inArray(sql`lower(${call.payload} ->> 'toolCallName')`, [...RUN_HANDOFF_TOOLS]),
    notExists(db.select({ seq: result.seq }).from(result).where(and(ofRun(result), eq(result.type, "TOOL_CALL_RESULT"),
      sql`${result.payload} ->> 'toolCallId' = ${call.payload} ->> 'toolCallId'`)))));
  // The retry notice lasts until the next text, reasoning, or tool frame (client-core live-retry.ts).
  const latestProgress = db.select({ retry: sql<boolean>`${progress.type} = 'CUSTOM'` }).from(progress).where(and(ofRun(progress),
    sql`(${progress.type} like 'TEXT_MESSAGE_%' or ${progress.type} like 'REASONING_%' or ${progress.type} like 'TOOL_CALL_%'
      or (${progress.type} = 'CUSTOM' and ${progress.payload} ->> 'name' = ${PROVIDER_RETRY_EVENT}))`))
    .orderBy(desc(progress.seq)).limit(1);

  // A failure shows for a minute, unless the chat was cleared after the error.
  const failedRecently = sql`(${selectedRun.status} = 'failed' and ${selectedRun.finishedAt} > ${recent}
    and coalesce(${error.seq} > ${selectedRun.resetSeq}, ${selectedRun.resetSeq} = 0))`;
  return db.select({
    botId: selectedRun.botId,
    threadId: selectedRun.threadId,
    runId: selectedRun.runId,
    createdAt: selectedRun.createdAt,
    active: selectedRun.active,
    queued: selectedRun.queued,
    paused: selectedRun.paused,
    hasParts: sql<boolean>`exists (${db.select({ seq: progress.seq }).from(progress).where(and(ofRun(progress),
      inArray(progress.type, ["TEXT_MESSAGE_CONTENT", "TOOL_CALL_START", "REASONING_MESSAGE_CONTENT"])))})`,
    retry: sql<boolean>`coalesce((${latestProgress}), false)`,
    handoff: sql<boolean>`(${delivering} or exists (${handoffCall}))`,
    legacyRunning: sql<BotRunActivity["running"]>`case when ${selectedRun.active} then case
      when ${delivering} then 'handoff'
      when ${selectedRun.initiator} = 'routine' or ${selectedRun.taskId} is not null then 'routine'
      else 'working' end end`,
    failure: sql<BotRunActivity["lastFailure"]>`case
      when ${failedRecently}
      then case when ${error.message} in (${PROVIDER_RUN_ERROR_MESSAGES.rateLimit}, ${PROVIDER_RUN_ERROR_MESSAGES.limit}, ${REMOTE_MODEL_ERROR_MESSAGES.model_rate_limited})
        then 'rate-limit' else 'failed' end end`,
    failedAt: sql<Date | null>`case when ${failedRecently} then ${selectedRun.finishedAt} end`.mapWith((value: string | Date) => new Date(value)),
    completedAt: sql<Date | null>`case when ${selectedRun.status} = 'completed' and ${selectedRun.finishedAt} > ${recent}
      then ${selectedRun.finishedAt} end`.mapWith((value: string | Date) => new Date(value)),
  }).from(selectedRun)
    .leftJoinLateral(error, eq(selectedRun.status, "failed"))
    .orderBy(selectedRun.threadId);
}

export async function getBotForUser(
  db: Db | DbTransaction,
  input: { botId: string; userId: string },
): Promise<Bot | undefined> {
  const [bot] = await db
    .select()
    .from(bots)
    .where(and(eq(bots.id, input.botId), eq(bots.userId, input.userId)))
    .limit(1);
  return bot;
}

/** Updates a non-archived bot of the user; undefined when there is no such bot. */
/**
 * A remote bot's saved secret, read at dial time: the run's bot snapshot may be older than a
 * runtime change that cleared it. Undefined without one. Archived bots never dial.
 */
export async function getRemoteBotSecret(db: Db | DbTransaction, botId: string) {
  const [row] = await db.select({
    userId: bots.userId, endpointUrl: bots.runtimeEndpointUrl, secretId: bots.runtimeSecretId, header: bots.runtimeSecretHeader,
  }).from(bots).where(and(eq(bots.id, botId), eq(bots.runtimeKind, "agui_remote"), isNull(bots.archivedAt))).limit(1);
  if (!row?.endpointUrl || !row.secretId || !row.header) return undefined;
  return { userId: row.userId, endpointUrl: row.endpointUrl, secretId: row.secretId, header: row.header };
}

export async function updateBot(
  db: Db,
  input: { botId: string; userId: string; actorId?: string; fields: Partial<BotFields>; memberActorId?: string },
): Promise<Bot | undefined> {
  return db.transaction(async (tx) => {
    const scope = and(eq(bots.id, input.botId), eq(bots.userId, input.userId), isNull(bots.archivedAt));
    const revokedUsers: string[] = [];
    if (input.fields.provider !== undefined) {
      const [current] = await tx.select({ provider: bots.provider }).from(bots).where(scope).for("update");
      if (current && current.provider !== input.fields.provider) {
        const grants = await tx.delete(hostBotGrants).where(eq(hostBotGrants.botId, input.botId)).returning({ userId: hostBotGrants.userId });
        for (const { userId } of grants) {
          if (await hasActiveBotAccess(tx, { userId, botId: input.botId })) continue;
          revokedUsers.push(userId);
          await cancelTaskContinuations(tx, and(eq(tasks.userId, userId), eq(tasks.botId, input.botId))!);
          await pauseRoutines(tx, and(eq(schedules.botId, input.botId), eq(schedules.userId, userId))!, input.actorId ?? input.userId, "access_revoked");
        }
      }
    }
    if (input.memberActorId) {
      // Grant changes take a share lock on this bot. Check the grant again after acquiring the write lock.
      const [current] = await tx.select({ id: bots.id }).from(bots).where(scope).for("update");
      if (!current) return undefined;
    }
    const [bot] = await tx.update(bots).set({ ...input.fields, updatedAt: sql`greatest(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', ${bots.updatedAt}) + interval '1 millisecond')`,
      ...(input.fields.runtimeEndpointUrl !== undefined ? {
        remoteSurfaceEpoch: sql`case when ${bots.runtimeEndpointUrl} is distinct from ${input.fields.runtimeEndpointUrl}::text
          then ${bots.remoteSurfaceEpoch} + 1 else ${bots.remoteSurfaceEpoch} end`,
      } : {}),
      ...(input.memberActorId ? { memberEdited: true } : {}),
    }).where(and(scope, input.memberActorId ? botAccessCondition(input.memberActorId, "manage") : undefined)).returning();
    if (bot || revokedUsers.length) await publishBotChanges(tx, [input.botId], { also: revokedUsers });
    if (revokedUsers.length) await publishThreadVisibilityChanges(tx, and(eq(threads.botId, input.botId), inArray(threads.userId, revokedUsers))!);
    if (bot && (input.fields.provider !== undefined || input.fields.modelId !== undefined || input.fields.runtimeKind !== undefined)) {
      await publishThreadChangesWhere(tx, eq(threads.botId, bot.id));
    }
    if (bot && input.fields.name !== undefined) {
      await publishThreadChangesWhere(tx, sql`exists (select 1 from ${botDeliveries}
        where ${botDeliveries.recipientBotId} = ${bot.id} and ${botDeliveries.userId} = ${threads.userId}
          and (${botDeliveries.sourceThreadId} = ${threads.id} or ${botDeliveries.recipientThreadId} = ${threads.id}))`);
    }
    return bot;
  });
}

export async function liftBotRestriction(db: Db, input: { actorId: string; botId: string; updatedAt: string }): Promise<Bot | "bot_changed" | undefined> {
  return db.transaction(async (tx) => {
    const scope = and(eq(bots.id, input.botId), isNull(bots.archivedAt), hostManagerCondition(input.actorId), botAccessCondition(input.actorId, "manage"));
    const [bot] = await tx.select().from(bots).where(scope).for("update");
    if (!bot?.memberEdited) return bot;
    if (bot.updatedAt.toISOString() !== input.updatedAt) return "bot_changed";
    const [reviewed] = await tx.update(bots).set({ memberEdited: false, updatedAt: new Date() }).where(scope).returning();
    if (!reviewed) return undefined;
    await publishBotChanges(tx, [reviewed.id]);
    await insertAuditEvent(tx, {
      userId: input.actorId, botId: bot.id, threadId: null, runId: null, toolCallId: null, initiatorKind: "person",
      eventType: "bot.restriction_lifted", action: "bot.restriction_lifted", intent: "write", target: { botId: bot.id },
      decision: "allow", decisionSource: "user_request", ruleId: null, ruleLabel: null, carriedOut: true, decidedEventId: null, errorName: null,
    });
    return reviewed;
  });
}

export async function wasBotRestrictionLifted(db: Db, botId: string): Promise<boolean> {
  const [event] = await db.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.botId, botId), eq(auditEvents.eventType, "bot.restriction_lifted"))).limit(1);
  return !!event;
}

/** Archives a bot of the user; undefined when nothing was archived. */
export async function archiveBot(
  db: Db,
  input: { botId: string; userId: string; actorId?: string; semanticMemoryEnabled?: boolean },
): Promise<Bot | undefined> {
  const now = new Date();
  return db.transaction(async (tx) => {
    const [bot] = await tx
      .update(bots)
      .set({ archivedAt: now, updatedAt: now })
      .where(
        and(
          eq(bots.id, input.botId),
          eq(bots.userId, input.userId),
          isNull(bots.archivedAt),
        ),
      )
      .returning();
    // Archiving pauses the bot's routines (rakazo wakeRoutine); a person re-enables them.
    if (bot) {
      await archiveBotApiKeys(tx, input);
      await cancelTaskContinuations(tx, eq(tasks.botId, bot.id));
      await publishBotChanges(tx, [bot.id], { includeArchived: true });
      await publishThreadVisibilityChanges(tx, eq(threads.botId, bot.id));
      await pauseRoutines(tx, and(eq(schedules.botId, bot.id), eq(schedules.enabled, true))!, input.actorId ?? input.userId, "bot_archived");
      if (input.semanticMemoryEnabled || await hasBotMemoryEmbeddings(tx, input)) await stageBotMemorySync(tx, input);
    }
    return bot;
  });
}
