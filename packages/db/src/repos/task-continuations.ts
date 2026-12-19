import { and, desc, eq, isNotNull, or, sql, type SQL } from "drizzle-orm";
import { TASK_CONTINUATION_LIMIT, TASK_NO_PROGRESS_LIMIT } from "@ownbot/contracts";
import type { DbTransaction } from "../client.ts";
import { artifacts, events, tasks, taskUpdates, type Run } from "../schema.ts";
import { hasActiveBotAccess } from "./host-access.ts";
import { cancelBackgroundJob, stageBackgroundJob } from "./job-outbox.ts";
import { publishTasksChange, taskThreadScope } from "./task-activity.ts";

const noRequest = { requestedContinueAt: null, requestedContinueNote: null, requestedContinueRunId: null };
export const noPendingContinuation = { continueAt: null, continueNote: null, continueAfterInterruption: false };
const interruptedNote = "Continue the task from the progress already made.";

export function taskContinuationJob({ userId, taskId }: { userId: string; taskId: string }) {
  return { name: "task.continue" as const, payload: { userId, taskId } };
}

export async function cancelTaskContinuations(tx: DbTransaction, match: SQL) {
  const cancelled = await tx.update(tasks).set({ ...noRequest, ...noPendingContinuation })
    .where(and(match, or(isNotNull(tasks.requestedContinueAt), isNotNull(tasks.continueAt))))
    .returning({ userId: tasks.userId, taskId: tasks.id });
  for (const task of cancelled) await cancelBackgroundJob(tx, taskContinuationJob(task));
  for (const userId of new Set(cancelled.map((task) => task.userId))) await publishTasksChange(tx, userId);
}

/** The terminal writer already holds the execution thread lock and has stored its terminal event. */
export async function settleTaskContinuation(tx: DbTransaction, userId: string, run: Run): Promise<boolean> {
  const scope = { userId, threadId: run.threadId, runId: run.id };
  const key = taskThreadScope(scope);
  const [task] = await tx.select().from(tasks).where(key).for("update");
  if (!task || task.state !== "open" || task.archivedAt) return false;

  const request = task.requestedContinueRunId === run.id ? task.requestedContinueAt : null;
  const patch: Partial<typeof tasks.$inferInsert> = request ? { ...noRequest } : {};
  const automatic = task.automaticRunId === run.id;
  let noProgress = task.noProgressCount;
  if (automatic) {
    const [progress] = await tx.execute<{ made: boolean }>(sql`select exists (
      select 1 from ${taskUpdates} where ${taskUpdates.userId} = ${userId} and ${taskUpdates.taskId} = ${task.id}
        and ${taskUpdates.runId} = ${run.id} and ${taskUpdates.kind} = 'note'
      union all
      select 1 from ${artifacts} where ${artifacts.userId} = ${userId} and ${artifacts.sourceThreadId} = ${run.threadId}
        and ${artifacts.sourceRunId} = ${run.id}
    ) as made`);
    noProgress = progress?.made ? 0 : Math.min(TASK_NO_PROGRESS_LIMIT, noProgress + 1);
    patch.automaticRunId = null;
    patch.noProgressCount = noProgress;
  }

  const [error] = run.status === "failed" && !run.stopRequestedAt ? await tx.select({ code: sql<string>`${events.payload}->>'code'` })
    .from(events).where(and(eq(events.threadId, run.threadId), eq(events.runId, run.id), eq(events.type, "RUN_ERROR")))
    .orderBy(desc(events.seq)).limit(1) : [];
  const interrupted = error?.code === "timeout" || error?.code === "interrupted";
  const wakeAt = interrupted ? new Date((run.finishedAt ?? new Date()).getTime() + 60_000)
    : run.status === "completed" && !run.stopRequestedAt ? request : null;
  const pause = task.continuationCount >= TASK_CONTINUATION_LIMIT ? "limit"
    : noProgress >= TASK_NO_PROGRESS_LIMIT ? "no_progress" : null;
  // A run that asks for nothing more has finished the task, so a limit never hides its result.
  const canContinue = wakeAt && !task.continuationPause && await hasActiveBotAccess(tx, task);
  const job = taskContinuationJob({ userId, taskId: task.id });
  if (canContinue && pause) {
    await tx.update(tasks).set({ ...patch, ...noPendingContinuation, continuationPause: pause }).where(key);
    await cancelBackgroundJob(tx, job);
    return true;
  }
  if (canContinue) {
    await tx.update(tasks).set({
      ...patch, continueAt: wakeAt, continueNote: request ? task.requestedContinueNote! : interruptedNote,
      continueAfterInterruption: interrupted,
    }).where(key);
    await stageBackgroundJob(tx, { job, availableAt: wakeAt });
  } else if (automatic || request) {
    await tx.update(tasks).set(patch).where(key);
  }
  return false;
}
