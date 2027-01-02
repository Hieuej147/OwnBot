import { and, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { TASK_REPORT_EVENT, TaskReportSchema, type RunScope, type RunStatus, type TaskReport, type ThreadTaskReportPage } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { bots, events, messagingRunOrigins, runs, tasks, threads } from "../schema.ts";
import { insertEvents } from "./events.ts";
import { botAccessCondition } from "./host-access.ts";
import { readRunResultText } from "./run-result.ts";
import { channelThreadGuard } from "./threads.ts";
import { recordTaskThreadActivity, taskThreadScope } from "./task-activity.ts";
import { plainTaskPreview, taskFailureReason, taskPendingMessage } from "./task-status.ts";

const reportEvent = and(sql`${events.type} = 'CUSTOM'`, isNull(events.runId), sql`${events.payload}->>'name' = ${TASK_REPORT_EVENT}`);
const REPORT_PAGE_SIZE = 100;
type ReportScope = { userId: string; threadId: string };

/** The origin's row lock orders reports with its other thread events, without joining its message branch. */
async function lockTaskReportOrigin(tx: DbTransaction, userId: string, threadId: string) {
  const [origin] = await tx.select({ id: threads.id, head: threads.headMessageId }).from(threads)
    .innerJoin(bots, and(eq(bots.id, threads.botId), botAccessCondition(userId)))
    .where(and(eq(threads.userId, userId), eq(threads.id, threadId))).for("no key update", { of: threads });
  return origin;
}

/**
 * A person's turn in a chat that is not a group, task, or messaging conversation. Only such a turn
 * can make its chat a task origin, and only such a turn sees the reports written there.
 */
export async function isOrdinaryChatTurn(db: Db | DbTransaction, scope: RunScope): Promise<boolean> {
  const [turn] = await db.select({ id: runs.id }).from(threads).innerJoin(runs, eq(runs.threadId, threads.id))
    .where(and(eq(threads.userId, scope.userId), eq(threads.id, scope.threadId), eq(runs.id, scope.runId),
      isNull(threads.archivedAt), eq(runs.initiator, "person"), isNull(runs.taskId), isNull(runs.botMessage), channelThreadGuard(),
      sql`not exists (select 1 from ${messagingRunOrigins}
        where ${messagingRunOrigins.userId} = ${threads.userId} and ${messagingRunOrigins.threadId} = ${threads.id}
          and ${messagingRunOrigins.runId} = ${runs.id})`));
  return turn !== undefined;
}

export async function writeTaskReport(tx: DbTransaction, scope: RunScope, status: TaskReport["status"], outcome?: RunStatus) {
  const [task] = await tx.select({ id: tasks.id, title: tasks.title, origin: tasks.originThreadId, pending: taskPendingMessage })
    .from(tasks).innerJoin(runs, and(eq(runs.threadId, tasks.executionThreadId), eq(runs.id, scope.runId)))
    .where(and(taskThreadScope(scope), eq(tasks.state, "open"), isNull(tasks.archivedAt)));
  if (!task?.origin || (status === "needs_input" && task.pending === null)) return;

  const origin = await lockTaskReportOrigin(tx, scope.userId, task.origin);
  if (!origin) return;
  const key = { taskId: task.id, runId: scope.runId, status };
  const [existing] = await tx.select({ id: events.id }).from(events).where(and(
    eq(events.threadId, origin.id), reportEvent,
    sql`${events.payload}->'value' @> ${JSON.stringify(key)}::jsonb`,
  )).limit(1);
  if (existing) return;

  let preview: string;
  if (status === "failed") {
    const [error] = await tx.select({ code: sql<string | null>`${events.payload}->>'code'`, message: sql<string | null>`${events.payload}->>'message'` })
      .from(events).where(and(eq(events.threadId, scope.threadId), eq(events.runId, scope.runId), eq(events.type, "RUN_ERROR")))
      .orderBy(desc(events.seq)).limit(1);
    preview = taskFailureReason(error?.code ?? null, error?.message ?? null);
  } else {
    const text = status === "needs_input" ? task.pending : await readRunResultText(tx, { ...scope, status: outcome ?? "completed" }, 320);
    preview = plainTaskPreview(text, 320) ?? (status === "needs_input" ? "Answer in the task to continue." : "The task run ended.");
  }
  const [event] = await insertEvents(tx, { threadId: origin.id, events: [{
    type: "CUSTOM", payload: { type: "CUSTOM", name: TASK_REPORT_EVENT, value: {
      ...key, title: task.title, preview, afterMessageId: origin.head,
    } },
  }] });
  return event;
}

/** Every way a run starts waiting for its person goes through here, so a task always reports it. */
export async function recordTaskNeedsInput(tx: DbTransaction, scope: RunScope): Promise<void> {
  await writeTaskReport(tx, scope, "needs_input");
  await recordTaskThreadActivity(tx, scope);
}

function taskReportRows(db: Db, scope: ReportScope, limit: number, context?: "current" | "earlier", before?: number) {
  return db.select({ seq: events.seq, createdAt: events.createdAt, value: sql<unknown>`${events.payload}->'value'` }).from(events)
    .innerJoin(threads, and(eq(threads.id, events.threadId), eq(threads.userId, scope.userId)))
    .where(and(eq(events.threadId, scope.threadId), reportEvent,
      context === "earlier" ? lt(events.seq, threads.resetSeq) : context === "current" ? gt(events.seq, threads.resetSeq) : undefined,
      before === undefined ? undefined : lt(events.seq, before)))
    .orderBy(desc(events.seq)).limit(limit);
}

function parseReports(rows: Awaited<ReturnType<typeof taskReportRows>>): TaskReport[] {
  return rows.reverse().flatMap(({ seq, createdAt, value }) => {
    const event = TaskReportSchema.safeParse({ ...(value as object), seq, createdAt: createdAt.toISOString() });
    return event.success ? [event.data] : [];
  });
}

export async function listTaskReports(db: Db, scope: ReportScope, recent?: number): Promise<TaskReport[]> {
  return parseReports(await taskReportRows(db, scope, Math.min(recent ?? REPORT_PAGE_SIZE, REPORT_PAGE_SIZE), recent === undefined ? undefined : "current"));
}

export async function listTaskReportPage(db: Db, scope: ReportScope, context: "current" | "earlier", before?: number): Promise<ThreadTaskReportPage> {
  const rows = await taskReportRows(db, scope, REPORT_PAGE_SIZE + 1, context, before);
  const page = rows.slice(0, REPORT_PAGE_SIZE);
  // Advance by stored rows so a legacy payload that fails validation cannot stall the cursor.
  const nextCursor = rows.length > REPORT_PAGE_SIZE ? page.at(-1)!.seq : null;
  return { taskReports: parseReports(page), nextCursor };
}
