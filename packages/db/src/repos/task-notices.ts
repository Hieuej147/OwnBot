import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { TASK_NOTICE_CONTEXT_BYTES, backgroundJobKey, type JobReceipt, type RunScope } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { artifacts, bots, events, messagingConversations, messagingRunOrigins, pendingTaskReports, runs, tasks, threads, type Bot, type Event, type Thread } from "../schema.ts";
import { lockActorAccess } from "./actor-access.ts";
import { pendingChatMessageIds } from "./chat-queue.ts";
import { activeBotAccessCondition } from "./host-access.ts";
import { deferBusyBackgroundJob, lockCurrentBackgroundJob, retireBackgroundJob, stageBackgroundJob } from "./job-outbox.ts";
import { readRunReplyText } from "./run-result.ts";
import { taskCanNotify } from "./task-status.ts";
import { channelThreadGuard } from "./threads.ts";

type Origin = Omit<RunScope, "runId">;

function noticeJob(payload: Origin) {
  return { name: "task.notice" as const, payload };
}

function noticeOrigin({ userId, threadId }: Origin) {
  return and(eq(threads.userId, userId), eq(threads.id, threadId), isNull(threads.archivedAt), channelThreadGuard(),
    sql`not exists (select 1 from ${messagingConversations} where ${messagingConversations.userId} = ${userId}
      and ${messagingConversations.threadId} = ${threads.id})
    and not exists (select 1 from ${messagingRunOrigins} where ${messagingRunOrigins.userId} = ${userId}
      and ${messagingRunOrigins.threadId} = ${threads.id})`);
}

export async function stageTaskNotice(tx: DbTransaction, userId: string, report: Event, availableAt: Date): Promise<void> {
  await tx.insert(pendingTaskReports).values({ eventId: report.id, threadId: report.threadId });
  await stageBackgroundJob(tx, { job: noticeJob({ userId, threadId: report.threadId }), availableAt });
}

/** Call with the owned origin locked. Reports and admissions serialize on that row. */
export async function pendingTaskNotices(tx: DbTransaction, scope: Origin) {
  return tx.select({
    id: events.id, title: tasks.title, threadId: runs.threadId, runId: runs.id, status: runs.status,
    failure: sql<string>`${events.payload}->'value'->>'preview'`,
  }).from(pendingTaskReports)
    .innerJoin(events, eq(events.id, pendingTaskReports.eventId))
    .innerJoin(threads, eq(threads.id, events.threadId))
    .innerJoin(bots, and(eq(bots.id, threads.botId), activeBotAccessCondition(scope.userId)))
    .innerJoin(tasks, and(eq(tasks.userId, scope.userId), eq(tasks.originThreadId, threads.id),
      eq(tasks.botId, threads.botId), sql`${tasks.id}::text = ${events.payload}->'value'->>'taskId'`))
    .innerJoin(runs, and(eq(runs.threadId, tasks.executionThreadId),
      sql`${runs.id}::text = ${events.payload}->'value'->>'runId'`))
    .where(and(noticeOrigin(scope), gt(events.seq, threads.resetSeq),
      isNull(runs.stopRequestedAt), inArray(runs.status, ["completed", "failed"]), taskCanNotify(sql`${runs.id}`)))
    .orderBy(events.seq);
}

export interface TaskNoticeResult {
  title: string;
  status: "completed" | "failed";
  result?: string | undefined;
  failure?: string | undefined;
  files: readonly string[];
}

export async function readTaskNoticeResults(tx: DbTransaction, userId: string, rows: Awaited<ReturnType<typeof pendingTaskNotices>>): Promise<TaskNoticeResult[]> {
  const results: TaskNoticeResult[] = [];
  for (const { title, threadId, runId, status: runStatus, failure } of rows) {
    const status = runStatus === "failed" ? "failed" : "completed";
    const result = await readRunReplyText(tx, { threadId, runId }, Math.ceil(TASK_NOTICE_CONTEXT_BYTES / rows.length));
    const files = await tx.select({ name: artifacts.name }).from(artifacts)
      .where(and(eq(artifacts.userId, userId), eq(artifacts.sourceThreadId, threadId), eq(artifacts.sourceRunId, runId)))
      .orderBy(artifacts.createdAt, artifacts.id).limit(21);
    results.push({ title, status, result, failure: status === "failed" ? failure : undefined, files: files.map(({ name }) => name) });
  }
  return results;
}

export async function markTaskReportsAnnounced(tx: DbTransaction, scope: Origin, ids: string[]) {
  if (!ids.length) return;
  await tx.delete(pendingTaskReports)
    .where(and(eq(pendingTaskReports.threadId, scope.threadId), inArray(pendingTaskReports.eventId, ids)));
}

export async function dispatchTaskNotice(db: Db, scope: Origin, receipt: JobReceipt, admit: (
  tx: DbTransaction, input: { bot: Bot; thread: Thread; reports: TaskNoticeResult[] },
) => Promise<boolean>): Promise<void> {
  if (receipt.userId !== scope.userId || receipt.key !== backgroundJobKey(noticeJob(scope))) return;
  await db.transaction(async (tx) => {
    const allowed = await lockActorAccess(tx, scope.userId);
    // Take the origin before the receipt, in the same order as the terminal report writer.
    const [thread] = await tx.select().from(threads)
      .where(and(eq(threads.userId, scope.userId), eq(threads.id, scope.threadId))).for("update");
    if (!await lockCurrentBackgroundJob(tx, receipt)) return;
    const [bot] = thread && allowed
      ? await tx.select().from(bots).where(and(eq(bots.id, thread.botId), activeBotAccessCondition(scope.userId))).for("share")
      : [];
    let pending = bot ? await pendingTaskNotices(tx, scope) : [];
    if (pending.length) {
      const sources = [...new Set(pending.map(({ threadId }) => threadId))];
      // A terminal writer can hold a task thread while waiting to write to this origin.
      // Skip those locks and retry rather than reversing the writer's lock order.
      const locked = await tx.select({ id: threads.id }).from(threads)
        .where(and(eq(threads.userId, scope.userId), inArray(threads.id, sources)))
        .orderBy(threads.id).for("share", { skipLocked: true });
      pending = await pendingTaskNotices(tx, scope);
      const lockedIds = new Set(locked.map(({ id }) => id));
      if (pending.some(({ threadId }) => !lockedIds.has(threadId))) {
        await deferBusyBackgroundJob(tx, receipt, scope);
        return;
      }
    }
    if (thread && bot && pending.length) {
      const [takeover] = await tx.select({ id: runs.id }).from(runs)
        .where(and(eq(runs.threadId, thread.id), eq(runs.status, "waiting_takeover"))).limit(1);
      // beginRun also checks the live run and expires or refuses pending interrupts.
      if (takeover || (await pendingChatMessageIds(tx, scope)).size ||
        !await admit(tx, { bot, thread, reports: await readTaskNoticeResults(tx, scope.userId, pending) })) {
        await deferBusyBackgroundJob(tx, receipt, scope);
        return;
      }
    }
    // The admitted turn took the reports above. Any other report here no longer qualifies and keeps only its card.
    if (thread) await tx.delete(pendingTaskReports).where(eq(pendingTaskReports.threadId, thread.id));
    if (!await retireBackgroundJob(tx, receipt)) throw new Error("Task notice job was replaced during admission");
  });
}
