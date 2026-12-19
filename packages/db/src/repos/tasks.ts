import { and, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  BOT_TASK_OPEN_LIMIT, MESSAGE_LINKED_EVENT, PLAN_ACTIVITY, PlanActivitySchema, TASK_TITLE_LIMIT, backgroundJobKey, planProgress, type BackgroundJob, type CreateTaskInput, type ExecutionIntent, type JobReceipt, type RunLease,
  type RunScope, type Task, type TaskActionInput, type TaskContinueInput, type TaskScope,
} from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { botWaits, bots, channelTasks, chatQueue, events, externalEffects, messages, runInterrupts, runs, scheduleFires, schedules, tasks, taskUpdates, threads, type Bot, type Thread } from "../schema.ts";
import { lockActorAccess } from "./actor-access.ts";
import { activeBotAccessCondition, botAccessCondition, hasActiveBotAccess } from "./host-access.ts";
import { cancelBackgroundJob, deferBackgroundJob, deferBusyBackgroundJob, lockCurrentBackgroundJob, retireBackgroundJob, stageBackgroundJob } from "./job-outbox.ts";
import { hasRunLease, ownedRun } from "./run-fence.ts";
import { requestRunStop } from "./run-leases.ts";
import { getRunRoutineLinks } from "./execution-intents.ts";
import { createThread, getThreadForUser, lockThreadForWrite } from "./threads.ts";
import { publishTasksChange, taskThreadScope } from "./task-activity.ts";
import { isOrdinaryChatTurn } from "./task-reports.ts";
import { settleInterruptInTransaction } from "./interrupts.ts";
import { transitionEffect } from "./effects.ts";
import { transitionRun } from "./runs.ts";
import { LIVE_TASK_RUNS, plainTaskPreview, taskActiveRun, taskDisplayStatus, taskFailureReason, taskLatestRunId, taskPendingMessage, taskWorkPending } from "./task-status.ts";
import { cancelTaskContinuations, noPendingContinuation, taskContinuationJob } from "./task-continuations.ts";

type TaskRow = typeof tasks.$inferSelect;
type TaskKey = { userId: string; taskId: string };
type TaskStart = Extract<BackgroundJob, { name: "task.start" }>["payload"];
type AdmitTaskRun = (
  tx: DbTransaction, input: { bot: Bot; thread: Thread; userMessages: ExecutionIntent["userMessages"]; initiator: ExecutionIntent["initiator"]; runId?: string },
) => Promise<boolean>;
const taskKey = ({ userId, taskId }: TaskKey) => and(eq(tasks.userId, userId), eq(tasks.id, taskId));
const latestRun = alias(runs, "task_latest_run");

function taskRows(db: Db | DbTransaction, userId: string) {
  const failure = sql<{ code: string | null; message: string | null } | null>`(select jsonb_build_object('code',
      ${events.payload}->>'code', 'message', ${events.payload}->>'message') from ${events}
    where ${events.threadId} = ${tasks.executionThreadId} and ${events.runId} = ${latestRun.id}
      and ${events.type} = 'RUN_ERROR' order by ${events.seq} desc limit 1)`;
  const answer = sql<string | null>`(select left(case when jsonb_typeof(${messages.content}) = 'string'
      then ${messages.content} #>> '{}' else ${messages.content}->>'text' end, 1000)
    from ${events} join ${messages} on ${messages.threadId} = ${events.threadId}
      and ${messages.id} = ${events.payload}->>'messageId' and ${messages.runId} = ${events.runId}
    where ${events.threadId} = ${tasks.executionThreadId} and ${events.runId} = ${latestRun.id}
      and ${events.type} = 'TEXT_MESSAGE_END' and ${events.payload}->>'subagentRunId' is null
      and ${messages.role} = 'assistant' and ${messages.content}->>'subagentRunId' is null
    order by ${events.seq} desc limit 1)`;
  return db.select({
    row: tasks, activeRun: taskActiveRun, pending: taskPendingMessage, queued: taskWorkPending,
    latest: { id: latestRun.id, status: latestRun.status, stopped: latestRun.stopRequestedAt },
    failure: sql<{ code: string | null; message: string | null } | null>`case when ${latestRun.status} = 'failed' then ${failure} end`,
    answer: sql<string | null>`case when ${latestRun.status} in ('completed', 'cancelled') or ${latestRun.stopRequestedAt} is not null then ${answer} end`,
    plan: sql<unknown>`(select ${events.payload}->'content' from ${events}
      where ${events.threadId} = ${tasks.executionThreadId} and ${events.runId} = ${latestRun.id}
        and ${events.type} = 'ACTIVITY_SNAPSHOT' and ${events.payload}->>'activityType' = ${PLAN_ACTIVITY}
        and ${events.payload}->>'subagentRunId' is null order by ${events.seq} desc limit 1)`,
    routineName: schedules.name,
  }).from(tasks)
    .innerJoin(bots, and(eq(bots.id, tasks.botId), botAccessCondition(userId)))
    .leftJoin(latestRun, and(eq(latestRun.threadId, tasks.executionThreadId), eq(latestRun.id, taskLatestRunId)))
    .leftJoin(schedules, and(eq(schedules.id, tasks.scheduleId), eq(schedules.userId, tasks.userId)));
}

type TaskProjection = Awaited<ReturnType<typeof taskRows>>[number];
function toTask({ row, activeRun, pending, queued, latest, failure, answer, plan, routineName }: TaskProjection): Task {
  const { id, botId, title, brief, state, source, executionThreadId, scheduleId, suggestedByBotId, summary, seenAt, lastActivityAt, createdAt, updatedAt, archivedAt } = row;
  const status = taskDisplayStatus(state, pending !== null, Boolean(activeRun) || queued, latest?.stopped ? "cancelled" : latest?.status ?? null);
  const progress = status === "working" ? PlanActivitySchema.safeParse(plan).data : undefined;
  const continueAt = row.continueAt?.toISOString() ?? null;
  const continuationPreview = row.continueNote?.replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, " ").trim()
    .slice(0, 160).replace(/[\uD800-\uDBFF]$/, "").trimEnd() ?? null;
  const next = status === "needs_input" ? plainTaskPreview(pending) ?? "Answer the bot to continue"
    : status === "failed" ? taskFailureReason(failure?.code ?? null, failure?.message ?? null)
    : status === "working" ? continueAt && !activeRun ? continuationPreview
      : progress ? planProgress(progress) : plainTaskPreview(summary)
    : status === "ready_for_review" || status === "stopped" ? plainTaskPreview(answer, 160, true) : null;
  return {
    id, botId, title, brief, state, source, threadId: executionThreadId, scheduleId, routineName, suggestedByBotId, summary,
    status, next, continueAt, continueNote: row.continueNote, activeRunId: activeRun, latestRunId: latest?.id ?? null, originThreadId: row.originThreadId,
    seenAt: seenAt?.toISOString() ?? null, lastActivityAt: lastActivityAt.toISOString(),
    createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString(), archivedAt: archivedAt?.toISOString() ?? null,
  };
}

export async function listTasks(db: Db, userId: string, scope: TaskScope) {
  const query = taskRows(db, userId).where(and(eq(tasks.userId, userId),
    scope === "archived" ? isNotNull(tasks.archivedAt) : isNull(tasks.archivedAt),
    scope === "up_next" ? eq(tasks.state, "saved")
      : scope === "resolved" ? eq(tasks.state, "done")
      : scope === "active" ? eq(tasks.state, "open") : undefined,
  )).orderBy(desc(scope === "archived" ? tasks.archivedAt : tasks.lastActivityAt), desc(tasks.id));
  const rows = await (scope === "resolved" || scope === "archived" ? query.limit(50) : query);
  return { tasks: rows.map(toTask) };
}

export async function getTask(db: Db | DbTransaction, scope: TaskKey) {
  const [task] = await taskRows(db, scope.userId).where(taskKey(scope));
  return task && toTask(task);
}

export async function listTaskUpdates(db: Db | DbTransaction, scope: TaskKey, limit?: number) {
  const query = db.select({ id: taskUpdates.id, taskId: taskUpdates.taskId, kind: taskUpdates.kind, text: taskUpdates.text, runId: taskUpdates.runId, createdAt: taskUpdates.createdAt })
    .from(taskUpdates).where(and(eq(taskUpdates.userId, scope.userId), eq(taskUpdates.taskId, scope.taskId)))
    .orderBy(desc(taskUpdates.createdAt), desc(taskUpdates.id));
  const rows = await (limit === undefined ? query : query.limit(limit));
  return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
}

function startJob(payload: TaskStart): Extract<BackgroundJob, { name: "task.start" }> {
  return { name: "task.start", payload };
}

async function stageStart(tx: DbTransaction, scope: TaskStart) {
  await stageBackgroundJob(tx, { job: startJob(scope), availableAt: new Date() });
}

async function verifyTaskToolRun(tx: DbTransaction, scope: RunScope, lease?: RunLease) {
  if (!await lockActorAccess(tx, scope.userId)) return false;
  await lockThreadForWrite(tx, scope);
  if (lease) return hasRunLease(tx, lease, { allowStop: false });
  const [run] = await tx.select({ id: runs.id }).from(runs)
    .where(and(ownedRun(scope), eq(runs.status, "running"), isNull(runs.stopRequestedAt))).for("update");
  return Boolean(run);
}

/**
 * A task made by a bot or a routine does not make more tasks, so tasks cannot spawn each other without end, and
 * bots and routines keep at most BOT_TASK_OPEN_LIMIT open tasks per person. A task the person made may hand off.
 */
async function botMayCreateTask(tx: DbTransaction, scope: RunScope) {
  const [parent] = await tx.select({ source: tasks.source }).from(tasks)
    .where(and(eq(tasks.userId, scope.userId), eq(tasks.executionThreadId, scope.threadId)));
  if (parent && parent.source !== "person") return false;
  const [row] = await tx.select({ open: sql<number>`count(*)::int` }).from(tasks).where(and(
    eq(tasks.userId, scope.userId), ne(tasks.source, "person"), inArray(tasks.state, ["open", "saved"]), isNull(tasks.archivedAt)));
  return (row?.open ?? 0) < BOT_TASK_OPEN_LIMIT;
}

async function taskRoutineId(tx: DbTransaction, scope: RunScope): Promise<string | undefined> {
  const { primary, ids } = await getRunRoutineLinks(tx, scope);
  if (primary ?? ids[0]) return primary ?? ids[0];
  // Group routines keep the occurrence on their root assignment's operation, not on the run.
  const [link] = await tx.execute<{ scheduleId: string }>(sql`
    with recursive lineage (id, parent_id, operation_id, channel_id) as (
      select id, parent_task_id, operation_id, channel_id from ${channelTasks}
      where user_id = ${scope.userId} and execution_thread_id = ${scope.threadId} and run_id = ${scope.runId}
        and root_initiator = 'routine'
      union all
      select parent.id, parent.parent_task_id, parent.operation_id, parent.channel_id
      from ${channelTasks} as parent join lineage on parent.id = lineage.parent_id
      where parent.user_id = ${scope.userId} and parent.channel_id = lineage.channel_id
    )
    select ${schedules.id} as "scheduleId" from lineage
    join ${schedules} on ${schedules.channelId} = lineage.channel_id and ${schedules.userId} = ${scope.userId}
    join ${scheduleFires} on ${scheduleFires.userId} = ${scope.userId} and ${scheduleFires.scheduleId} = ${schedules.id}
    where lineage.parent_id is null and lineage.operation_id = 'routine:' || ${schedules.id}::text || ':' || ${scheduleFires.id}::text
    limit 1`);
  return link?.scheduleId;
}

export async function createTask(db: Db, input: CreateTaskInput & { userId: string; title?: string; fromRun?: RunScope; lease?: RunLease; effectId?: string }) {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, input.userId)) return;
    if (input.fromRun) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('ownbot.tasks.create:' || ${input.userId}::uuid::text, 0))`);
      if (input.fromRun.userId !== input.userId || !await verifyTaskToolRun(tx, input.fromRun, input.lease)
        || !await botMayCreateTask(tx, input.fromRun)) return;
    }
    const [bot] = await tx.select().from(bots).where(and(eq(bots.id, input.botId), activeBotAccessCondition(input.userId))).for("share");
    if (!bot) return;
    const scheduleId = input.fromRun ? await taskRoutineId(tx, input.fromRun) : undefined;
    const originThreadId = input.fromRun && !scheduleId && await isOrdinaryChatTurn(tx, input.fromRun) ? input.fromRun.threadId : undefined;
    const suggestedBy = input.fromRun && await getThreadForUser(tx, input.fromRun);
    const title = input.title ?? Array.from(input.text.trim().split(/[\r\n]/u, 1)[0]!.trim()).slice(0, TASK_TITLE_LIMIT).join("");
    const thread = await createThread(tx, { userId: input.userId, botId: bot.id, title, autoTitle: true });
    const [task] = await tx.insert(tasks).values({
      ...(input.effectId ? { id: input.effectId } : {}),
      userId: input.userId, botId: bot.id, botOwnerId: bot.userId, executionThreadId: thread.id,
      title, brief: input.text, scheduleId: scheduleId ?? null, suggestedByBotId: suggestedBy?.botId ?? null,
      originThreadId, originThreadUserId: originThreadId ? input.userId : undefined,
      state: input.start ? "open" : "saved",
      source: scheduleId ? "routine" : input.fromRun ? "bot" : "person",
      seenAt: input.fromRun ? null : sql`transaction_timestamp()`,
    }).returning();
    if (input.start) await stageStart(tx, { userId: input.userId, taskId: task!.id });
    await publishTasksChange(tx, input.userId);
    return getTask(tx, { userId: input.userId, taskId: task!.id });
  });
}

async function stopTaskWork(tx: DbTransaction, task: TaskRow) {
  const scope = { userId: task.userId, threadId: task.executionThreadId };
  await cancelTaskContinuations(tx, taskKey({ userId: task.userId, taskId: task.id })!);
  await cancelBackgroundJob(tx, startJob({ userId: task.userId, taskId: task.id }));
  await cancelBackgroundJob(tx, { name: "chat.queue", payload: scope });
  await tx.update(chatQueue).set({ status: "cancelled", reason: null, runId: null, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(chatQueue.userId, scope.userId), eq(chatQueue.threadId, scope.threadId), inArray(chatQueue.status, ["queued", "steering"])));
  const live = await tx.select({ id: runs.id }).from(runs)
    .where(and(eq(runs.threadId, scope.threadId), inArray(runs.status, LIVE_TASK_RUNS)));
  const stopping: RunScope[] = [];
  for (const run of live) {
    const runScope = { ...scope, runId: run.id };
    if (await requestRunStop(tx, runScope) === "requested") stopping.push(runScope);
  }
  const pending = await tx.select().from(runInterrupts).where(and(eq(runInterrupts.userId, scope.userId),
    eq(runInterrupts.threadId, scope.threadId), eq(runInterrupts.status, "pending")));
  for (const interrupt of pending) {
    const settled = await settleInterruptInTransaction(tx, { ...scope, interruptId: interrupt.id, to: "cancelled", resolvedByRunId: null });
    if (!settled.ok) continue;
    if (interrupt.effectId) await transitionEffect(tx, { ...scope, effectId: interrupt.effectId, to: "denied" });
    await transitionRun(tx, { threadId: scope.threadId, runId: interrupt.runId, from: ["waiting_input"], to: "cancelled", finishedAt: new Date() });
  }
  const takeovers = await tx.select({ id: runs.id }).from(runs)
    .where(and(eq(runs.threadId, scope.threadId), eq(runs.status, "waiting_takeover")));
  for (const run of takeovers) await transitionRun(tx, { threadId: scope.threadId, runId: run.id, from: ["waiting_takeover"], to: "cancelled", finishedAt: new Date() });
  await tx.delete(botWaits).where(and(eq(botWaits.userId, scope.userId), eq(botWaits.requestThreadId, scope.threadId)));
  return stopping;
}

export async function applyTaskAction(db: Db, scope: TaskKey, input: TaskActionInput) {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, scope.userId)) return "not_found";
    const current = await getTask(tx, scope);
    if (!current) return "not_found";
    const [thread] = await tx.select({ id: threads.id }).from(threads)
      .where(and(eq(threads.userId, scope.userId), eq(threads.id, current.threadId))).for("update");
    if (!thread) return "not_found";
    const [projection] = await taskRows(tx, scope.userId).where(taskKey(scope));
    if (!projection) return "not_found";
    const task = projection.row;
    const key = taskKey(scope);
    let stopping: RunScope[] = [];
    if (input.action === "seen") {
      const through = new Date(Math.min(new Date(input.through).getTime(), task.lastActivityAt.getTime()));
      if (!task.seenAt || through > task.seenAt) {
        await tx.update(tasks).set({ seenAt: through }).where(key);
        await publishTasksChange(tx, scope.userId);
      }
      return { stopping };
    }
    if (input.action === "archive" && task.archivedAt) return { stopping };
    if (task.archivedAt && !["unarchive", "delete"].includes(input.action)) return "task_conflict";
    const patch: Partial<TaskRow> = {};
    let update: { kind: typeof taskUpdates.$inferInsert["kind"]; text: string } | undefined;
    switch (input.action) {
      case "rename": patch.title = input.title; break;
      case "archive": patch.archivedAt = new Date(); break;
      case "unarchive":
        if (!task.archivedAt) return { stopping };
        patch.archivedAt = null;
        break;
      case "delete":
        if (task.state !== "saved") return "task_conflict";
        await cancelTaskContinuations(tx, key!);
        await tx.delete(threads).where(and(eq(threads.id, task.executionThreadId), eq(threads.userId, scope.userId)));
        await publishTasksChange(tx, scope.userId);
        return { stopping };
      case "start":
        if (task.state === "open") return { stopping };
        if (task.state !== "saved") return "task_conflict";
        if (!await hasActiveBotAccess(tx, task)) return "task_conflict";
        patch.state = "open";
        await stageStart(tx, scope);
        break;
      case "retry": {
        const target = input.runId ?? current.latestRunId;
        if (!target || toTask(projection).status !== "failed" || target !== projection.latest?.id) return "task_conflict";
        if (!await hasActiveBotAccess(tx, task)) return "task_conflict";
        await stageStart(tx, { ...scope, retryOfRunId: target });
        break;
      }
      case "continue": {
        const [waiting] = await tx.select({ at: tasks.continueAt }).from(tasks).where(key).for("update");
        if (!waiting?.at) return { stopping };
        if (!await hasActiveBotAccess(tx, task)) return "task_conflict";
        const now = new Date();
        patch.continueAt = waiting.at > now ? now : waiting.at;
        await stageBackgroundJob(tx, { job: taskContinuationJob(scope), availableAt: now });
        break;
      }
      case "stop": {
        const runId = projection.activeRun;
        if (runId) {
          const runScope = { userId: scope.userId, threadId: task.executionThreadId, runId };
          if (await requestRunStop(tx, runScope) === "requested") stopping.push(runScope);
        } else await cancelTaskContinuations(tx, key!);
        break;
      }
      case "done":
        if (task.state === "done") return { stopping };
        if (task.state !== "open") return "task_conflict";
        patch.state = "done";
        update = { kind: "decision", text: "Marked as done." };
        break;
      case "reopen":
        if (task.state === "open") return { stopping };
        if (task.state !== "done") return "task_conflict";
        patch.state = "open";
        update = { kind: "reopened", text: "Reopened." };
    }
    if (patch.archivedAt || patch.state === "done") stopping = await stopTaskWork(tx, task);
    if (patch.title) await tx.update(threads).set({ title: patch.title, titleSource: "user" }).where(and(
      eq(threads.id, task.executionThreadId), eq(threads.userId, scope.userId),
    ));
    await tx.update(tasks).set({ ...patch, updatedAt: sql`clock_timestamp()`, lastActivityAt: sql`clock_timestamp()` }).where(key);
    if (update) await tx.insert(taskUpdates).values({ ...update, userId: scope.userId, taskId: task.id, executionThreadId: task.executionThreadId });
    await publishTasksChange(tx, scope.userId);
    return { stopping };
  });
}

export async function dispatchTaskStart(db: Db, scope: TaskStart, receipt: JobReceipt, admit: AdmitTaskRun): Promise<void> {
  if (receipt.userId !== scope.userId || receipt.key !== backgroundJobKey(startJob(scope))) return;
  await db.transaction(async (tx) => {
    const allowed = await lockActorAccess(tx, scope.userId);
    const [found] = await tx.select({ id: threads.id }).from(tasks).innerJoin(threads,
      and(eq(threads.id, tasks.executionThreadId), eq(threads.userId, tasks.userId)))
      .where(taskKey(scope)).for("update", { of: threads });
    if (!await lockCurrentBackgroundJob(tx, receipt)) return;
    const [projection] = found ? await taskRows(tx, scope.userId).where(taskKey(scope)) : [];
    const task = projection?.row;
    if (allowed && task?.state === "open" && !task.archivedAt) {
      const thread = await getThreadForUser(tx, { userId: scope.userId, threadId: task.executionThreadId });
      const [bot] = await tx.select().from(bots).where(and(eq(bots.id, task.botId), activeBotAccessCondition(scope.userId))).for("share");
      const [update] = scope.updateId ? await tx.select({ text: taskUpdates.text }).from(taskUpdates)
        .where(and(eq(taskUpdates.id, scope.updateId), eq(taskUpdates.taskId, scope.taskId), eq(taskUpdates.userId, scope.userId))) : [];
      const retry = scope.retryOfRunId ? await taskRetryInput(tx, task, scope.retryOfRunId, projection?.latest?.id) : undefined;
      if (bot && thread && (!scope.updateId || update) && (!scope.retryOfRunId || retry)) {
        const userMessages = retry?.userMessages ?? [{ id: crypto.randomUUID(), text: update?.text ?? task.brief }];
        const initiator = retry?.initiator ?? (update || task.source === "person" ? "person" : "bot");
        if (!await admit(tx, { bot, thread, userMessages, initiator })) {
          await deferBusyBackgroundJob(tx, receipt, { threadId: thread.id });
          return;
        }
      }
    }
    await retireBackgroundJob(tx, receipt);
    await publishTasksChange(tx, scope.userId);
  });
}

export async function dispatchTaskContinuation(db: Db, scope: TaskKey, receipt: JobReceipt, admit: AdmitTaskRun, now?: Date): Promise<void> {
  if (receipt.userId !== scope.userId || receipt.key !== backgroundJobKey(taskContinuationJob(scope))) return;
  await db.transaction(async (tx) => {
    const allowed = await lockActorAccess(tx, scope.userId);
    const [found] = await tx.select({ threadId: threads.id, botId: threads.botId }).from(tasks).innerJoin(threads,
      and(eq(threads.id, tasks.executionThreadId), eq(threads.userId, tasks.userId)))
      .where(taskKey(scope)).for("update", { of: threads });
    const [bot] = allowed && found ? await tx.select().from(bots)
      .where(and(eq(bots.id, found.botId), activeBotAccessCondition(scope.userId))).for("share") : [];
    const [waiting] = found ? await tx.select({ task: tasks, pending: taskPendingMessage }).from(tasks)
      // The join keeps column names qualified inside the shared status SQL.
      .innerJoin(threads, eq(threads.id, tasks.executionThreadId)).where(taskKey(scope)).for("update", { of: tasks }) : [];
    const task = waiting?.task;
    if (!await lockCurrentBackgroundJob(tx, receipt)) return;
    const thread = bot && task?.state === "open" && !task.archivedAt
      ? await getThreadForUser(tx, { userId: scope.userId, threadId: task.executionThreadId }) : undefined;
    if (task?.continueAt && bot && thread && !thread.archivedAt && await hasActiveBotAccess(tx, task)) {
      if (task.continueAt > (now ?? new Date())) {
        await deferBackgroundJob(tx, receipt, task.continueAt);
        return;
      }
      const text = [
        "This is an automatic continuation of the task.",
        ...(task.continueAfterInterruption ? [
          "The previous run was cut off. Check what was already done. Do not repeat an action with outside effects unless you have verified that it did not happen.",
        ] : []),
        `Next step: ${task.continueNote}`,
      ].join("\n\n");
      const runId = crypto.randomUUID();
      if (waiting?.pending || !await admit(tx, { bot, thread, runId, initiator: "bot", userMessages: [{ id: crypto.randomUUID(), text }] })) {
        await deferBusyBackgroundJob(tx, receipt, { threadId: thread.id });
        return;
      }
      await tx.update(tasks).set({
        ...noPendingContinuation, automaticRunId: runId, continuationCount: task.continuationCount + 1,
      }).where(taskKey(scope));
    } else if (task?.continueAt) {
      await tx.update(tasks).set(noPendingContinuation).where(taskKey(scope));
    }
    await retireBackgroundJob(tx, receipt);
    await publishTasksChange(tx, scope.userId);
  });
}

async function taskRetryInput(tx: DbTransaction, task: TaskRow, runId: string, latestId: string | undefined) {
  if (runId !== latestId) return;
  const [run] = await tx.select().from(runs).where(and(eq(runs.threadId, task.executionThreadId), eq(runs.id, runId),
    eq(runs.status, "failed"), isNull(runs.stopRequestedAt)));
  if (!run) return;
  // An interrupt answer is single-use. Start a fresh turn from the request that led to it.
  const previousIntent = run.executionIntent?.userMessages.length ? undefined : (await tx.select({ intent: runs.executionIntent })
    .from(runs).innerJoin(events, and(eq(events.threadId, runs.threadId), eq(events.runId, runs.id), eq(events.type, "RUN_STARTED")))
    .where(and(eq(runs.threadId, task.executionThreadId), sql`jsonb_array_length(${runs.executionIntent}->'userMessages') > 0`))
    .orderBy(desc(events.seq)).limit(1))[0]?.intent;
  const input = previousIntent ?? run.executionIntent;
  if (input?.userMessages.length) {
    return { initiator: run.initiator, userMessages: input.userMessages.map((message) => ({ ...message, id: crypto.randomUUID() })) };
  }
  const [previous] = await tx.select({
    text: sql<string | null>`case when jsonb_typeof(${messages.content}) = 'string'
      then ${messages.content} #>> '{}' else ${messages.content}->>'text' end`,
    attachments: sql<ExecutionIntent["userMessages"][number]["attachments"]>`${messages.content}->'attachments'`,
  }).from(messages).innerJoin(threads, and(eq(threads.id, messages.threadId), eq(threads.userId, task.userId)))
    .leftJoin(events, and(eq(events.threadId, messages.threadId), eq(events.type, MESSAGE_LINKED_EVENT),
      sql`${events.payload}->>'messageId' = ${messages.id}`))
    .where(and(eq(messages.threadId, task.executionThreadId), eq(messages.role, "user")))
    .orderBy(sql`${events.seq} desc nulls last`, desc(messages.createdAt), desc(messages.id)).limit(1);
  return {
    initiator: run.initiator,
    userMessages: [{ id: crypto.randomUUID(), text: previous?.text ?? task.brief, attachments: previous?.attachments ?? undefined }],
  };
}

export async function writeTaskProgress(db: Db, scope: RunScope, input: { summary?: string | undefined; note?: string | undefined },
  effect: { id: string; lease?: RunLease },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!await verifyTaskToolRun(tx, scope, effect.lease)) return false;
    const [task] = await tx.select().from(tasks).where(taskThreadScope(scope));
    if (!task || task.archivedAt || task.state !== "open" || !await hasActiveBotAccess(tx, task)) return false;
    if (!await insertTaskProgress(tx, task, scope, effect.id, input.note ?? input.summary!)) return false;
    await tx.update(tasks).set({
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      lastActivityAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
    }).where(taskKey({ userId: scope.userId, taskId: task.id }));
    await publishTasksChange(tx, scope.userId);
    return true;
  });
}

async function insertTaskProgress(tx: DbTransaction, task: TaskRow, scope: RunScope, effectId: string, text: string) {
  const [update] = await tx.insert(taskUpdates).values({
    id: effectId, taskId: task.id, userId: scope.userId, executionThreadId: scope.threadId, kind: "note", text, runId: scope.runId,
  }).onConflictDoNothing().returning({ id: taskUpdates.id });
  return Boolean(update);
}

const continuationEffect = (scope: RunScope, id: string) => and(eq(externalEffects.id, id),
  eq(externalEffects.userId, scope.userId), eq(externalEffects.threadId, scope.threadId), eq(externalEffects.tool, "task_continue"),
  sql`coalesce(${externalEffects.executedRunId}, ${externalEffects.runId}) = ${scope.runId}`);

export async function getTaskContinuationReceipt(db: Db | DbTransaction, scope: RunScope, id: string) {
  const [effect] = await db.select({ at: externalEffects.taskContinueAt }).from(externalEffects).where(continuationEffect(scope, id));
  return effect?.at ?? undefined;
}

export async function requestTaskContinuation(db: Db, scope: RunScope, input: TaskContinueInput, effect: { id: string; lease?: RunLease }, now?: Date) {
  return db.transaction(async (tx) => {
    if (!await verifyTaskToolRun(tx, scope, effect.lease)) return;
    const [task] = await tx.select().from(tasks).where(taskThreadScope(scope)).for("update");
    if (!task || task.archivedAt || task.state !== "open" || !await hasActiveBotAccess(tx, task)) return;
    const existing = await getTaskContinuationReceipt(tx, scope, effect.id);
    if (existing) return existing;
    const at = new Date((now ?? new Date()).getTime() + input.afterMinutes * 60_000);
    const [committed] = await tx.update(externalEffects).set({ taskContinueAt: at })
      .where(and(continuationEffect(scope, effect.id), eq(externalEffects.status, "executing"), isNull(externalEffects.taskContinueAt)))
      .returning({ id: externalEffects.id });
    if (!committed) return;
    if (input.progress) await insertTaskProgress(tx, task, scope, effect.id, input.progress);
    await tx.update(tasks).set({
      requestedContinueRunId: scope.runId, requestedContinueAt: at, requestedContinueNote: input.next,
      lastActivityAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
    }).where(taskKey({ userId: scope.userId, taskId: task.id }));
    await publishTasksChange(tx, scope.userId);
    return at;
  });
}

export async function hasTaskProgressReceipt(db: Db, scope: RunScope, id: string) {
  const [row] = await db.select({ id: taskUpdates.id }).from(taskUpdates).where(and(eq(taskUpdates.id, id),
    eq(taskUpdates.userId, scope.userId), eq(taskUpdates.executionThreadId, scope.threadId), eq(taskUpdates.runId, scope.runId)));
  return Boolean(row);
}
