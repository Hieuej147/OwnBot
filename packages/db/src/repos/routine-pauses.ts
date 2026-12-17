import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { RoutinePauseReason } from "@ownbot/contracts";
import type { DbTransaction } from "../client.ts";
import { routineTasks, runs, scheduleFires, schedules, tasks } from "../schema.ts";
import { insertAuditEvent } from "./audit.ts";
import { publishTasksChange } from "./task-activity.ts";
import { cancelBackgroundJob, stageBackgroundJob } from "./job-outbox.ts";

type Routine = typeof schedules.$inferSelect;

export async function stageWakeup(tx: DbTransaction, routine: Routine) {
  const job = { name: "routine.wakeup" as const, payload: { userId: routine.userId, routineId: routine.id, scheduledFor: (routine.nextRunAt ?? new Date(0)).toISOString() } };
  if (routine.enabled && routine.nextRunAt) await stageBackgroundJob(tx, { job, availableAt: routine.nextRunAt });
  else await cancelBackgroundJob(tx, job);
  const [linked] = await tx.select({ id: tasks.id }).from(tasks)
    .where(and(eq(tasks.userId, routine.userId), eq(tasks.scheduleId, routine.id))).limit(1);
  if (linked) await publishTasksChange(tx, routine.userId);
}

export async function recordRoutineChange(tx: DbTransaction, routine: Routine, actorId: string, eventType: "routine.created" | "routine.updated" | "routine.paused", reason?: RoutinePauseReason, automatic = false) {
  await insertAuditEvent(tx, {
    userId: actorId, botId: routine.botId, threadId: actorId === routine.userId ? routine.threadId : null,
    runId: null, toolCallId: null, initiatorKind: automatic ? "system" : "person", eventType, action: eventType, intent: "write",
    target: { routineId: routine.id, personId: routine.userId, ...(reason ? { reason } : {}) },
    decision: "allow", decisionSource: automatic ? "configuration" : "user_request", ruleId: null, ruleLabel: null, carriedOut: true,
    decidedEventId: null, errorName: null,
  });
}

/** Stops pending fires while preserving accepted history and the creator's run scope. */
export async function cancelRoutineFires(tx: DbTransaction, routine: Routine, reason: RoutinePauseReason) {
  const scope = and(eq(scheduleFires.userId, routine.userId), eq(scheduleFires.scheduleId, routine.id));
  const linkedRun = sql`(coalesce(${scheduleFires.runThreadId}, ${routine.threadId}::uuid), ${scheduleFires.runId}) = (${runs.threadId}, ${runs.id})`;
  const skipped = await tx.update(scheduleFires).set({ status: "skipped", reason, leaseToken: null, leaseUntil: null })
    .where(and(scope, eq(scheduleFires.status, "pending"), sql`not exists (select 1 from ${runs} where ${linkedRun} and ${runs.status} <> 'queued')`))
    .returning({ runId: scheduleFires.runId });
  for (const fire of skipped) {
    if (!fire.runId) continue;
    const [run] = await tx.select({ taskId: runs.taskId }).from(runs).where(and(eq(runs.threadId, routine.threadId), eq(runs.id, fire.runId), eq(runs.status, "queued"))).for("update");
    if (run?.taskId) await tx.delete(routineTasks).where(and(eq(routineTasks.id, run.taskId), eq(routineTasks.userId, routine.userId), eq(routineTasks.scheduleId, routine.id)));
  }
  const linkedFire = sql`exists (select 1 from ${scheduleFires} where ${scope} and ${linkedRun})`;
  const task = sql`exists (select 1 from ${routineTasks} where ${routineTasks.userId} = ${routine.userId} and ${routineTasks.scheduleId} = ${routine.id} and ${routineTasks.threadId} = ${runs.threadId} and ${routineTasks.id} = ${runs.taskId})`;
  await tx.update(runs).set({ stopRequestedAt: sql`clock_timestamp()` }).where(reason === "access_revoked"
    ? and(inArray(runs.status, ["queued", "running"]), or(linkedFire, task))
    : and(eq(runs.status, "queued"), linkedFire));
  return skipped.length;
}

export async function pauseRoutines(tx: DbTransaction, scope: SQL, actorId: string, reason: RoutinePauseReason, automatic = false) {
  const rows = await tx.update(schedules).set({ enabled: false, pauseReason: reason, updatedAt: sql`now()` }).where(scope).returning();
  for (const row of rows) {
    await stageWakeup(tx, row);
    await cancelRoutineFires(tx, row, reason);
    await recordRoutineChange(tx, row, actorId, "routine.paused", reason, automatic);
  }
  return rows;
}
