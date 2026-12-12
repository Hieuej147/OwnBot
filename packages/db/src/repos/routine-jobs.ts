import { actorAccessCondition, lockActorAccess } from "./actor-access.ts";
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import type { Db } from "../client.ts";
import { backgroundJobs, events, externalEffects, routineTasks, runs, scheduleFires, threads, users } from "../schema.ts";
import { transitionRun } from "./runs.ts";
import { lockThreadForWrite } from "./threads.ts";
import { publishThreadChanges } from "./thread-changes.ts";
import type { RoutineHookPayload, ThinkingLevel } from "@ownbot/contracts";

/** Restore missing continuation jobs before the startup orphan sweep. */
export async function reconcileRoutineJobs(db: Db, owner?: string): Promise<void> {
  const owners = await db.select({ id: users.id }).from(users).where(and(owner ? eq(users.id, owner) : undefined, actorAccessCondition(users.id)));
  for (const { id: userId } of owners) {
    const running = await db.select({ runId: runs.id, threadId: runs.threadId, taskId: runs.taskId }).from(runs)
      .innerJoin(threads, eq(threads.id, runs.threadId))
      .innerJoin(routineTasks, eq(routineTasks.id, runs.taskId))
      .where(and(eq(threads.userId, userId), eq(routineTasks.userId, userId), eq(runs.status, "running"), eq(runs.initiator, "routine")));
    for (const run of running) {
      await db.transaction(async (tx) => {
        await lockThreadForWrite(tx, { userId, threadId: run.threadId });
        const [fire] = await tx.select().from(scheduleFires).where(and(eq(scheduleFires.userId, userId), eq(scheduleFires.runId, run.runId))).for("update");
        if (!fire || fire.status === "skipped" || fire.status === "failed") return;
        const [event] = await tx.select({ id: events.id }).from(events).innerJoin(threads, eq(threads.id, events.threadId)).where(and(eq(threads.userId, userId), eq(events.threadId, run.threadId), eq(events.runId, run.runId))).limit(1);
        const [effect] = await tx.select({ id: externalEffects.id }).from(externalEffects).where(and(eq(externalEffects.userId, userId), eq(externalEffects.threadId, run.threadId), eq(externalEffects.runId, run.runId))).limit(1);
        if (event || effect) return;
        const leased = await transitionRun(tx, { threadId: run.threadId, runId: run.runId, from: ["running"], to: "leased" });
        if (!leased.ok) return;
        const queued = await transitionRun(tx, { threadId: run.threadId, runId: run.runId, from: ["leased"], to: "queued" });
        if (!queued.ok) throw new Error("Unable to restore an unstarted routine run");
        await tx.update(routineTasks).set({ status: "queued" }).where(and(eq(routineTasks.id, run.taskId!), eq(routineTasks.userId, userId)));
        await tx.update(scheduleFires).set({ status: "pending", reason: null, leaseUntil: null, leaseToken: null }).where(and(eq(scheduleFires.id, fire.id), eq(scheduleFires.userId, userId)));
        await publishThreadChanges(tx, [run.threadId]);
      });
    }
    const queued = await db.select({ runId: runs.id, threadId: runs.threadId }).from(runs)
      .innerJoin(threads, eq(threads.id, runs.threadId))
      .innerJoin(routineTasks, eq(routineTasks.id, runs.taskId))
      .where(and(eq(threads.userId, userId), eq(routineTasks.userId, userId), eq(runs.status, "queued"), eq(runs.initiator, "routine")));
    for (const run of queued) {
      await db.insert(backgroundJobs).values({ userId, threadId: run.threadId, runId: run.runId }).onConflictDoNothing({ target: [backgroundJobs.threadId, backgroundJobs.runId, backgroundJobs.kind] });
      await db.update(scheduleFires).set({ leaseUntil: null, leaseToken: null }).where(and(eq(scheduleFires.userId, userId), eq(scheduleFires.runId, run.runId), eq(scheduleFires.status, "pending")));
      await db.update(backgroundJobs).set({ leaseUntil: null, leaseToken: null, finishedAt: null, attempts: 0 }).where(and(eq(backgroundJobs.userId, userId), eq(backgroundJobs.threadId, run.threadId), eq(backgroundJobs.runId, run.runId)));
    }
  }
}

export type ClaimedRoutineJob = { state: "claimed"; id: string; runId: string; token: string; prompt: string; modelId: string | null; thinkingLevel: ThinkingLevel | null; untrustedPayload: RoutineHookPayload | null };

/**
 * The user's next due job, leased. exhausted: it used its attempts and was settled. failed: it could
 * not be read or settled; it is closed (its fire failed) so it never holds up the user's other jobs.
 */
export async function claimRoutineJob(db: Db, input: { userId: string; now?: Date }): Promise<ClaimedRoutineJob | { state: "exhausted" } | { state: "failed" } | undefined> {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, input.userId)) return undefined;
    const clock = input.now ? sql`${input.now.toISOString()}::timestamptz` : sql`clock_timestamp()`;
    const [job] = await tx.select().from(backgroundJobs).where(and(eq(backgroundJobs.userId, input.userId), isNull(backgroundJobs.finishedAt), or(isNull(backgroundJobs.leaseUntil), lte(backgroundJobs.leaseUntil, clock)))).orderBy(backgroundJobs.createdAt).limit(1).for("update", { skipLocked: true });
    if (!job) return undefined;
    const scope = and(eq(backgroundJobs.id, job.id), eq(backgroundJobs.userId, input.userId));
    try {
      // A savepoint: a failure undoes this job's writes and leaves the transaction usable.
      return await tx.transaction(async (step): Promise<ClaimedRoutineJob | { state: "exhausted" } | undefined> => {
        const [task] = await step.select({ prompt: routineTasks.prompt, modelId: routineTasks.modelId, thinkingLevel: routineTasks.thinkingLevel, untrustedPayload: routineTasks.untrustedPayload }).from(runs).innerJoin(threads, eq(threads.id, runs.threadId)).innerJoin(routineTasks, eq(routineTasks.id, runs.taskId)).where(and(eq(threads.userId, input.userId), eq(routineTasks.userId, input.userId), eq(runs.threadId, job.threadId), eq(runs.id, job.runId)));
        if (!task) { await step.update(backgroundJobs).set({ finishedAt: clock }).where(scope); return undefined; }
        if (job.attempts >= 10) {
          await lockThreadForWrite(step, { userId: input.userId, threadId: job.threadId });
          const [time] = await step.execute<{ now: Date }>(sql`select ${clock} as now`);
          const cancelled = await transitionRun(step, { threadId: job.threadId, runId: job.runId, from: ["queued"], to: "cancelled", finishedAt: new Date(time!.now) });
          if (cancelled.ok) {
            await step.update(scheduleFires).set({ status: "failed", reason: "attempts_exhausted", leaseUntil: null, leaseToken: null }).where(and(eq(scheduleFires.userId, input.userId), eq(scheduleFires.runId, job.runId), eq(scheduleFires.status, "pending")));
            if (cancelled.run.taskId) await step.update(routineTasks).set({ status: "finished" }).where(and(eq(routineTasks.userId, input.userId), eq(routineTasks.id, cancelled.run.taskId)));
            await publishThreadChanges(step, [job.threadId]);
          }
          await step.update(backgroundJobs).set({ finishedAt: clock, leaseUntil: null, leaseToken: null }).where(scope);
          return { state: "exhausted" };
        }
        const token = crypto.randomUUID();
        await step.update(backgroundJobs).set({ leaseToken: token, leaseUntil: sql`${clock} + interval '1 minute'`, attempts: sql`${backgroundJobs.attempts} + 1` }).where(scope);
        return { state: "claimed", id: job.id, runId: job.runId, token, ...task };
      });
    } catch {
      await tx.update(scheduleFires).set({ status: "failed", reason: "job_failed", leaseUntil: null, leaseToken: null }).where(and(eq(scheduleFires.userId, input.userId), eq(scheduleFires.runId, job.runId), eq(scheduleFires.status, "pending")));
      await tx.update(backgroundJobs).set({ finishedAt: clock, leaseUntil: null, leaseToken: null }).where(scope);
      return { state: "failed" };
    }
  });
}

/** How long a job that waits for its thread sleeps before its next try (about one sweep). */
const REQUEUE_DELAY = sql`interval '20 seconds'`;

/**
 * finished: done. retry: tried again once its lease ends; the attempt counts. requeue: waiting is
 * not failing (a busy thread, a lost dispatch lock), so the attempt is given back and the job sleeps
 * briefly, never re-claimed in the same sweep.
 */
export async function finishRoutineJob(db: Db, input: { userId: string; id: string; token: string; result: "finished" | "retry" | "requeue"; now?: Date }): Promise<void> {
  const clock = input.now ? sql`${input.now.toISOString()}::timestamptz` : sql`clock_timestamp()`;
  const set = input.result === "finished" ? { finishedAt: clock, leaseUntil: null, leaseToken: null }
    : input.result === "requeue" ? { leaseToken: null, leaseUntil: sql`${clock} + ${REQUEUE_DELAY}`, attempts: sql`greatest(${backgroundJobs.attempts} - 1, 0)` }
    : { leaseToken: null };
  await db.update(backgroundJobs).set(set).where(and(eq(backgroundJobs.userId, input.userId), eq(backgroundJobs.id, input.id), eq(backgroundJobs.leaseToken, input.token)));
}
