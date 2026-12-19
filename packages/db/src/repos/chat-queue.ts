import { recordTaskThreadActivity, reopenTaskForReply, taskThreadIsClosed } from "./task-activity.ts";
import { lockActorAccess } from "./actor-access.ts";
import { botAccessCondition } from "./host-access.ts";
import { and, eq, inArray, max, min, sql } from "drizzle-orm";
import {
  backgroundJobKey, DEFAULT_BUSY_MESSAGE_MODE, STEERABLE_PROVIDERS,
  type Attachment, type ChatQueueStatus, type JobReceipt, type PendingChatQueueItem, type RunScope,
} from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { bots, chatQueue, events, messages, pendingTaskReports, runs, threads, type Bot, type Thread } from "../schema.ts";
import { RUN_STEER_CHANNEL } from "./bot-deliveries.ts";
import { deferBusyBackgroundJob, isCurrentBackgroundJob, retireBackgroundJob, stageBackgroundJob } from "./job-outbox.ts";
import { publishThreadChanges } from "./thread-changes.ts";
import { resolveChatAttachments } from "./chat-uploads.ts";
import { channelThreadGuard } from "./threads.ts";

type ThreadScope = Omit<RunScope, "runId">;
type MessageScope = ThreadScope & { id: string };
type QueueAction = { kind: "edit"; text: string } | { kind: "cancel" | "steer" | "move-first" };
type QueueResult = ChatQueueStatus | "not_found" | "thread_idle" | "message_conflict" | "message_not_queued" | "steer_unavailable" | "thread_archived" | "bot_archived" | "invalid_body";

const pending = inArray(chatQueue.status, ["queued", "steering"]);

function inThread(scope: ThreadScope) {
  return and(eq(chatQueue.userId, scope.userId), eq(chatQueue.threadId, scope.threadId));
}

function steering(scope: RunScope) {
  return and(inThread(scope), eq(chatQueue.runId, scope.runId), eq(chatQueue.status, "steering"));
}

async function lockThread(tx: DbTransaction, scope: ThreadScope, directOnly = false) {
  const [thread] = await tx.select().from(threads).where(and(
    eq(threads.userId, scope.userId), eq(threads.id, scope.threadId), directOnly ? channelThreadGuard({ includeTaskThreads: true }) : undefined,
  )).for("update");
  return thread;
}

async function threadBot(tx: DbTransaction, thread: Thread) {
  const [bot] = await tx.select().from(bots).where(and(
    botAccessCondition(thread.userId), eq(bots.id, thread.botId),
  )).for("share");
  return bot;
}

async function activeRun(tx: DbTransaction, thread: Thread) {
  const [run] = await tx.select().from(runs).where(and(
    eq(runs.threadId, thread.id), inArray(runs.status, ["queued", "leased", "running"]),
  )).orderBy(sql`case ${runs.status} when 'running' then 0 when 'leased' then 1 else 2 end`, runs.createdAt).limit(1);
  return run;
}

async function notifySteer(tx: DbTransaction, threadId: string) {
  await tx.execute(sql`select pg_notify(${RUN_STEER_CHANNEL}, ${threadId})`);
}

function supportsSteer(bot: Bot, run: Awaited<ReturnType<typeof activeRun>>) {
  if (run?.executionIntent?.taskReports?.notice) return false;
  const { runtimeKind, provider } = run?.executionIntent?.bot ?? bot;
  if (runtimeKind === "agui_remote") return Boolean(run?.leaseOwner && run.executionIntent?.webChat && !run.executionIntent.compactContext);
  return runtimeKind === "cli" && provider !== null && provider !== undefined && STEERABLE_PROVIDERS.includes(provider);
}

async function hasPendingTaskReports(tx: DbTransaction, thread: Thread) {
  const [report] = await tx.select({ id: events.id }).from(pendingTaskReports)
    .innerJoin(events, eq(events.id, pendingTaskReports.eventId))
    .where(and(eq(pendingTaskReports.threadId, thread.id), sql`${events.seq} > ${thread.resetSeq}`)).limit(1);
  return !!report;
}

export async function enqueueChatMessage(db: Db, scope: MessageScope & { text: string; voice?: true | undefined; artifactIds?: string[] }): Promise<QueueResult> {
  return db.transaction(async (tx) => {
    const thread = await lockThread(tx, scope, Boolean(scope.artifactIds?.length));
    if (!thread) return "not_found";
    // The owner can retry the same message after its run settles, without changing its contents.
    const existing = async () => {
      const [row] = await tx.select({ status: chatQueue.status, threadId: chatQueue.threadId }).from(chatQueue)
        .where(and(eq(chatQueue.userId, scope.userId), eq(chatQueue.id, scope.id)));
      return row && (row.threadId === scope.threadId ? row.status : "message_conflict" as const);
    };
    const replay = await existing();
    if (replay) return replay;
    if (thread.archivedAt || await taskThreadIsClosed(tx, scope, true)) return "thread_archived";
    const bot = await threadBot(tx, thread);
    if (!bot || bot.archivedAt) return "bot_archived";
    const attachments = await resolveChatAttachments(tx, scope.userId, bot.id, scope.artifactIds ?? [], true);
    const [message] = await tx.select({ id: messages.id }).from(messages)
      .innerJoin(threads, and(eq(threads.id, messages.threadId), eq(threads.userId, scope.userId)))
      .where(and(eq(messages.threadId, thread.id), eq(messages.id, scope.id)));
    if (message) return "message_conflict";
    const run = await activeRun(tx, thread);
    if (!run) return "thread_idle";
    const cli = (run.executionIntent?.bot ?? bot).runtimeKind === "cli";
    const canSteer = supportsSteer(bot, run);
    // Voice guidance and pending task results belong to a new turn.
    const autoSteer = !scope.voice && !attachments.length && canSteer && run.status === "running" && !run.stopRequestedAt
      && (bot.busyMessageMode ?? DEFAULT_BUSY_MESSAGE_MODE) === "steer" && !await hasPendingTaskReports(tx, thread);
    const [end] = await tx.select({ position: max(chatQueue.position) }).from(chatQueue)
      .where(and(inThread(scope), pending));
    const status = autoSteer ? "steering" : "queued";
    const [inserted] = await tx.insert(chatQueue).values({
      id: scope.id, userId: scope.userId, threadId: scope.threadId, text: scope.text, voice: scope.voice,
      attachments: attachments.length ? attachments : null, status, position: (end?.position ?? 0) + 1,
      reason: !attachments.length && cli && !canSteer ? "provider_unsupported" : null,
      runId: autoSteer ? run.id : null,
      createdAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
    }).onConflictDoNothing().returning({ id: chatQueue.id });
    if (!inserted) return (await existing()) ?? "message_conflict";
    await reopenTaskForReply(tx, scope);
    if (autoSteer) await notifySteer(tx, thread.id);
    await publishThreadChanges(tx, [thread.id]);
    await recordTaskThreadActivity(tx, scope);
    return status;
  });
}

export async function changeChatMessage(db: Db, scope: MessageScope, action: QueueAction): Promise<QueueResult> {
  return db.transaction(async (tx) => {
    const thread = await lockThread(tx, scope);
    if (!thread) return "not_found";
    const key = and(inThread(scope), eq(chatQueue.id, scope.id));
    const [item] = await tx.select().from(chatQueue).where(key).for("update");
    if (!item) return "not_found";
    if (item.status !== "queued") return "message_not_queued";

    const fields: Partial<typeof chatQueue.$inferInsert> = {};
    switch (action.kind) {
      case "edit":
        if (!action.text.trim() && !item.attachments?.length) return "invalid_body";
        fields.text = action.text;
        break;
      case "cancel":
        fields.status = "cancelled";
        fields.reason = null;
        break;
      case "move-first": {
        const [first] = await tx.select({ position: min(chatQueue.position) }).from(chatQueue)
          .where(and(inThread(scope), pending));
        if (first?.position === item.position) return "queued";
        fields.position = first!.position! - 1;
        break;
      }
      case "steer": {
        if (item.voice || item.attachments?.length) return "steer_unavailable";
        const bot = await threadBot(tx, thread);
        const run = await activeRun(tx, thread);
        if (!bot || bot.archivedAt || thread.archivedAt || !run || run.status !== "running"
          || run.stopRequestedAt || !supportsSteer(bot, run) || await hasPendingTaskReports(tx, thread)) return "steer_unavailable";
        fields.status = "steering";
        fields.runId = run.id;
        fields.reason = null;
        await notifySteer(tx, thread.id);
        break;
      }
    }
    await tx.update(chatQueue).set({ ...fields, updatedAt: sql`clock_timestamp()` }).where(key);
    await publishThreadChanges(tx, [thread.id]);
    return fields.status ?? "queued";
  });
}

export async function listPendingChatMessages(db: Db, scope: ThreadScope): Promise<PendingChatQueueItem[]> {
  const rows = await db.select({
    id: chatQueue.id, text: chatQueue.text, voice: chatQueue.voice, attachments: chatQueue.attachments, status: chatQueue.status, reason: chatQueue.reason,
  }).from(chatQueue).where(and(inThread(scope), pending)).orderBy(chatQueue.position, chatQueue.id);
  return rows.flatMap(({ voice, status, attachments, ...row }) => status === "queued" || status === "steering"
    ? [{ ...row, status, ...(voice ? { voice: true as const } : {}), ...(attachments ? { attachments } : {}) }] : []);
}

/** A normal transcript replay cannot claim an id that the host is already holding for dispatch. */
export async function pendingChatMessageIds(tx: DbTransaction, scope: ThreadScope): Promise<Set<string>> {
  const rows = await tx.select({ id: chatQueue.id }).from(chatQueue).where(and(inThread(scope), pending));
  return new Set(rows.map(({ id }) => id));
}

export function listChatSteers(db: Db, scope: RunScope) {
  return db.select({
    id: chatQueue.id, text: chatQueue.text, createdAt: sql<string>`(${chatQueue.updatedAt} at time zone 'UTC')::text`,
  }).from(chatQueue).where(steering(scope)).orderBy(chatQueue.position, chatQueue.id);
}

export async function getChatSteer(db: Db, scope: RunScope & { id: string }) {
  const [row] = await db.select().from(chatQueue).where(and(steering(scope), eq(chatQueue.id, scope.id)));
  return row;
}

export async function markChatMessageSteered(tx: DbTransaction, scope: RunScope & { id: string }): Promise<void> {
  const [row] = await tx.update(chatQueue).set({ status: "steered", updatedAt: sql`clock_timestamp()` })
    .where(and(steering(scope), eq(chatQueue.id, scope.id))).returning({ id: chatQueue.id });
  if (!row) throw new Error("The chat message is no longer steering");
  await publishThreadChanges(tx, [scope.threadId]);
}

export async function releaseChatSteers(db: Db | DbTransaction, scope: RunScope, id?: string): Promise<void> {
  await db.transaction(async (tx) => {
    const rows = await tx.update(chatQueue).set({ status: "queued", reason: "steer_failed", runId: null, updatedAt: sql`clock_timestamp()` })
      .where(and(steering(scope), id === undefined ? undefined : eq(chatQueue.id, id))).returning({ id: chatQueue.id });
    if (rows.length) await publishThreadChanges(tx, [scope.threadId]);
  });
}

export async function stageChatQueue(tx: DbTransaction, scope: RunScope): Promise<void> {
  await releaseChatSteers(tx, scope);
  const payload = { userId: scope.userId, threadId: scope.threadId };
  const [queued] = await tx.select({ id: chatQueue.id }).from(chatQueue)
    .where(and(inThread(scope), eq(chatQueue.status, "queued"))).limit(1);
  if (queued) await stageBackgroundJob(tx, { job: { name: "chat.queue", payload }, availableAt: new Date() });
}

/** The receipt, messages and new run change together under the thread lock. */
export async function dispatchChatQueue(db: Db, scope: ThreadScope, receipt: JobReceipt, admit: (
  tx: DbTransaction, input: { bot: Bot; thread: Thread; messages: { id: string; text: string; voice?: true; attachments?: Attachment[] }[] },
) => Promise<string | undefined>): Promise<void> {
  if (receipt.userId !== scope.userId || receipt.key !== backgroundJobKey({ name: "chat.queue", payload: scope })) return;
  await db.transaction(async (tx) => {
    const thread = await lockThread(tx, scope);
    if (!(await isCurrentBackgroundJob(tx, receipt))) return;
    if (!await lockActorAccess(tx, scope.userId)) { await retireBackgroundJob(tx, receipt); return; }
    const queued = and(inThread(scope), eq(chatQueue.status, "queued"));
    const items = await tx.select({ id: chatQueue.id, text: chatQueue.text, voice: chatQueue.voice, attachments: chatQueue.attachments }).from(chatQueue)
      .where(queued).orderBy(chatQueue.position, chatQueue.id).for("update");
    if (thread && items.length > 0 && !await taskThreadIsClosed(tx, scope)) {
      const bot = await threadBot(tx, thread);
      const runId = bot && !bot.archivedAt && !thread.archivedAt
        ? await admit(tx, { bot, thread, messages: items.map(({ voice, attachments, ...item }) => ({
          ...item, ...(voice ? { voice: true as const } : {}), ...(attachments ? { attachments } : {}),
        })) })
        : undefined;
      if (!runId) {
        await deferBusyBackgroundJob(tx, receipt, scope);
        return;
      }
      await tx.update(chatQueue).set({ status: "sent", reason: null, runId, updatedAt: sql`clock_timestamp()` })
        .where(and(queued, inArray(chatQueue.id, items.map(({ id }) => id))));
      await publishThreadChanges(tx, [thread.id]);
    }
    if (!(await retireBackgroundJob(tx, receipt))) throw new Error("Chat queue job was replaced during dispatch");
    await recordTaskThreadActivity(tx, scope);
  });
}
