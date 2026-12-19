import { getThreadTask, recordTaskThreadActivity } from "./task-activity.ts";
import { and, eq, sql } from "drizzle-orm";
import { PROVIDER_RUN_ERROR_MESSAGES as provider, routineOutcomeIsQuiet } from "@ownbot/contracts";
import { botDeliveries, events, routineTasks, schedules, tasks, threads } from "../schema.ts";
import { stageBackgroundJob, wakeRoutineCapacityWaiters, wakeThreadJobWaiters } from "./job-outbox.ts";
import type { DbTransaction } from "../client.ts";
import type { Run } from "../schema.ts";
import { stageChatQueue } from "./chat-queue.ts";
import { stageBotReply } from "./bot-deliveries.ts";
import { stageChannelTaskResult } from "./channel-tasks.ts";
import { publishThreadChangesWhere } from "./thread-changes.ts";
import { stageMobilePush } from "./mobile-push.ts";
import { notifyRoutineOutcome } from "./notifications.ts";
import { taskCanNotify } from "./task-status.ts";
import { writeTaskReport } from "./task-reports.ts";
import { stageTaskNotice } from "./task-notices.ts";
import { settleTaskContinuation } from "./task-continuations.ts";

/** A one-way delivery is shown as delivered in its sender's chat when its recipient run ends. */
export async function publishSettledDeliveryChanges(tx: DbTransaction, scope: { userId: string; threadId: string; runId: string }) {
  await publishThreadChangesWhere(tx, sql`exists (select 1 from ${botDeliveries}
    where ${botDeliveries.sourceThreadId} = ${threads.id} and ${botDeliveries.userId} = ${scope.userId}
      and ${botDeliveries.recipientThreadId} = ${scope.threadId} and ${botDeliveries.recipientRunId} = ${scope.runId}
      and not ${botDeliveries.expectsReply} and ${botDeliveries.interruptedAt} is null)`);
}

/**
 * Stages queued chat work, private bot replies and channel task results. Every terminal writer calls this in the transaction that ends the run.
 */
export async function stageRunOutcome(tx: DbTransaction, userId: string, run: Run, previousStatus?: Run["status"]): Promise<void> {
  const routine = run.initiator === "routine" || run.taskId !== null;
  if (routine) await notifyRoutineOutcome(tx);
  // A run that only handles another bot's message is not a reply to the person.
  const notice = run.executionIntent?.taskReports?.notice === true;
  const internal = notice || (run.botMessage !== null && run.botMessage.replyToMessageId === undefined);
  const report = routine && run.status === "completed" ? run.routineOutcome : null;
  const notifyNow = !routineOutcomeIsQuiet(report) && report?.urgency !== "digest";
  if (run.taskId && (run.status === "failed" || run.status === "completed")) {
    const [routine] = await tx.select({ failures: schedules.accountFailures }).from(routineTasks)
      .innerJoin(schedules, and(eq(schedules.id, routineTasks.scheduleId), eq(schedules.userId, userId)))
      .where(and(eq(routineTasks.id, run.taskId), eq(routineTasks.threadId, run.threadId), eq(routineTasks.userId, userId)));
    if (routine) {
      const [error] = run.status === "failed" ? await tx.select({ message: sql<string>`${events.payload}->>'message'` }).from(events)
        .where(and(eq(events.threadId, run.threadId), eq(events.runId, run.id), eq(events.type, "RUN_ERROR"), sql`${events.payload}->>'code' = 'provider'`)).orderBy(events.seq).limit(1) : [];
      const accountErrors: string[] = [provider.signIn, provider.limit, provider.model];
      const transientErrors: string[] = [provider.rateLimit, provider.unavailable];
      const action = error && accountErrors.includes(error.message) ? "backoff"
        : error && !run.retryOfRunId && transientErrors.includes(error.message) ? "retry"
        : run.status === "completed" && routine.failures > 0 ? "clear" : null;
      if (action) await stageBackgroundJob(tx, { job: { name: "routine.recover", payload: { userId, threadId: run.threadId, runId: run.id, action } },
        availableAt: new Date((run.finishedAt ?? new Date()).getTime() + (action === "retry" ? 12 * 60_000 : 0)) });
    }
  }
  await stageChatQueue(tx, { userId, threadId: run.threadId, runId: run.id });
  await stageBotReply(tx, userId, run);
  await publishSettledDeliveryChanges(tx, { userId, threadId: run.threadId, runId: run.id });
  const channelResultStaged = await stageChannelTaskResult(tx, userId, run);
  const task = notice ? undefined : await getThreadTask(tx, { userId, threadId: run.threadId });
  if (task) {
    if (await settleTaskContinuation(tx, userId, run)) {
      await writeTaskReport(tx, { userId, threadId: run.threadId, runId: run.id }, "needs_input");
    }
    const [eligible] = await tx.select({ id: tasks.id }).from(tasks)
      .where(and(eq(tasks.userId, userId), eq(tasks.executionThreadId, run.threadId), taskCanNotify(run.id)));
    if (eligible && task.originThreadId) {
      const written = await writeTaskReport(tx, { userId, threadId: run.threadId, runId: run.id },
        run.stopRequestedAt || run.status === "cancelled" ? "stopped" : run.status === "failed" ? "failed" : "ready_for_review", run.stopRequestedAt ? "cancelled" : run.status);
      if (written && !run.stopRequestedAt && (run.status === "completed" || run.status === "failed")) {
        await stageTaskNotice(tx, userId, written, run.finishedAt ?? written.createdAt);
      }
    }
    await recordTaskThreadActivity(tx, { userId, threadId: run.threadId });
    if (eligible && !run.stopRequestedAt) await stageMobilePush(tx, { userId, threadId: run.threadId, subjectId: run.id, kind: "task_review" });
  } else if ((routine || !channelResultStaged) && !internal && notifyNow && (run.status === "completed" || run.status === "failed")) {
    await stageMobilePush(tx, { userId, threadId: run.threadId, subjectId: run.id, kind: routine ? "routine" : "reply" });
  }
  await wakeThreadJobWaiters(tx, { userId, threadId: run.threadId });
  if (routine && previousStatus === "running") await wakeRoutineCapacityWaiters(tx, userId);
}
