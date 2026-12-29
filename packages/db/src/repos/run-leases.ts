import { recordAdmissionRefusal, recordRunDispatch } from "./run-metrics.ts";
import { hasActorAccess, lockActorAccess } from "./actor-access.ts";
import { cancelRunCliApprovals } from "./cli-approvals.ts";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, notInArray, or, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { INTERRUPTED_RUN_ERROR_MESSAGE, MESSAGE_LINKED_EVENT, JobReceiptSchema, backgroundJobKey, RunLeaseSchema, RunScopeSchema, type JobReceipt, type RunLease, type RunScope } from "@ownbot/contracts";
import { INTERACTIVE_RUN_CHANNEL, type Db, type DbTransaction } from "../client.ts";
import { events, externalEffects, routineTasks, runInterrupts, runs, threads } from "../schema.ts";
import { lockThreadForWrite } from "./threads.ts";
import { expireThreadInterrupts } from "./begin-run.ts";
import { transitionRun } from "./runs.ts";
import { insertEvents, taskNoticeTerminalEvents } from "./events.ts";
import { logRunEvents, type ProjectRunMessages } from "./run-batch.ts";
import type { Event } from "../schema.ts";
import type { ThreadEventInput } from "./events.ts";
import { cancelBackgroundJob, deferBackgroundJob, deferBusyBackgroundJob, lockCurrentBackgroundJob, stageBackgroundJob, wakeRoutineCapacityWaiters, wakeStoppedRoutineWaiter } from "./job-outbox.ts";
import { checkBotHookRunSource } from "./inbound-authorization.ts";
import { checkMessagingRunSource } from "./messaging-authorization.ts";
import { hasRunLease, ownedRun, recordRunExecutionStart, RunLeaseLostError } from "./run-fence.ts";
export { RunLeaseLostError } from "./run-fence.ts";
import { stageRunOutcome } from "./run-outcome.ts";
import { settleTaskContinuation } from "./task-continuations.ts";
import { releaseChatSteers } from "./chat-queue.ts";
import { pendingRunSecretRequest } from "./interrupts.ts";
import { hasActiveBotAccess, publishThreadBotChange } from "./host-access.ts";
import { recordTerminalReply } from "./thread-read-state.ts";
import { lockRunClaims, readHostDrain } from "./host-drain.ts";
import { startupMemoryRefusal, type RunStartupAdmission } from "./run-startup-memory.ts";
export { hasRunLease } from "./run-fence.ts";

export const RUN_EVENT_CHANNEL = "ownbot_events";
export const RUN_STOP_CHANNEL = "ownbot_stop";

/** Called after admission commits. The queued row is the source of truth. */
export async function nudgeInteractiveRun(db: Db, { userId, threadId, runId }: RunScope): Promise<void> {
  await db.execute(sql`select pg_notify(${INTERACTIVE_RUN_CHANNEL}, ${JSON.stringify({ userId, threadId, runId })})`);
}

const queuedDirect = sql`${runs.directDispatch} and ${runs.status} = 'queued'`;
const runningDirect = sql`${runs.directDispatch} and ${runs.status} = 'running'`;
const resumePriority = (intent: SQLWrapper) =>
  sql`case when ${intent} -> 'resume' <> 'null'::jsonb or ${intent} ? 'vaultResult' then 0 else 1 end`;

/** Only offer thread heads. A busy thread must not fill the recovery batch. */
export function listQueuedInteractiveRuns(db: Db, options: { stopping: boolean; limit: number }) {
  const sibling = alias(runs, "sibling");
  return db.select({ userId: threads.userId, threadId: runs.threadId, runId: runs.id }).from(runs)
    .innerJoin(threads, eq(threads.id, runs.threadId))
    .where(and(queuedDirect, options.stopping ? isNotNull(runs.stopRequestedAt) : isNull(runs.stopRequestedAt),
      sql`not exists (select 1 from ${runs} as "sibling" where ${sibling.threadId} = ${runs.threadId} and ${sibling.status} = 'running')`,
      options.stopping ? undefined : sql`not exists (select 1 from ${runs} as "sibling"
        where ${sibling.threadId} = ${runs.threadId} and ${sibling.status} = 'queued' and ${sibling.stopRequestedAt} is null
          and (${resumePriority(sibling.executionIntent)}, ${sibling.createdAt}, ${sibling.id}) <
              (${resumePriority(runs.executionIntent)}, ${runs.createdAt}, ${runs.id}))`,
      options.stopping ? undefined : sql`not exists (select 1 from ${runInterrupts} where ${runInterrupts.threadId} = ${runs.threadId}
        and ${runInterrupts.userId} = ${threads.userId} and ${runInterrupts.status} = 'pending' and ${runInterrupts.expiresAt} > statement_timestamp())`))
    .orderBy(asc(runs.createdAt), asc(runs.threadId), asc(runs.id)).limit(options.limit);
}

/** Fence the transition to work that may contact providers or perform effects. */
export function markRunExecutionStarted(db: Db, lease: RunLease): Promise<void> {
  return withRunLease(db, lease, lease, (tx) => recordRunExecutionStart(tx, lease));
}

/** Graceful worker exits hand unstarted work to the same recovery path as a lost worker. */
export function yieldUnstartedRunLease(db: Db, lease: RunLease): Promise<boolean> {
  return withRunLease(db, lease, lease, async (tx) => {
    const [candidate] = await tx.update(runs).set({ leaseUntil: sql`clock_timestamp()` }).where(and(
      ownedRun(lease), eq(runs.executionSetupFence, lease.fence), isNull(runs.executionStartedAt),
    )).returning({ id: runs.id });
    return Boolean(candidate);
  }, { allowStop: true });
}

/** Claim only a queued run. Expired running runs must go through conservative recovery first. */
export async function claimRunLease(db: Db, input: RunScope & { owner: string; durationMs: number; receipt?: JobReceipt;
  maxConcurrent?: number; maxInteractive?: number; trackRuntimeStart?: boolean; startup?: RunStartupAdmission }): Promise<RunLease | "busy" | "stopping" | "finished" | undefined> {
  const parsed = RunScopeSchema.safeParse({ userId: input.userId, threadId: input.threadId, runId: input.runId });
  if (!parsed.success) return undefined;
  if (!RunLeaseSchema.shape.owner.safeParse(input.owner).success || !Number.isInteger(input.durationMs) || input.durationMs < 1000 || input.durationMs > 300_000) throw new Error("Invalid run lease options");
  const scope = parsed.data;
  const maxConcurrent = input.maxConcurrent ?? 8;
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 1000) throw new Error("Invalid run concurrency limit");
  const maxInteractive = input.maxInteractive;
  if (maxInteractive !== undefined && (!Number.isSafeInteger(maxInteractive) || maxInteractive < 1)) throw new Error("Invalid interactive run concurrency limit");
  const receipt = input.receipt ? JobReceiptSchema.parse(input.receipt) : undefined;
  if (receipt && maxInteractive !== undefined) throw new Error("Interactive claims do not use a job receipt");
  if (receipt && (receipt.userId !== scope.userId || receipt.key !== backgroundJobKey({ name: "run.continue", payload: scope }))) return undefined;
  const dispatched = Date.now();
  const started = performance.now();
  let admitted: Date | undefined;
  const result = await db.transaction(async (tx) => {
    // A single lock covers the aggregate check and claim across every worker and user.
    await lockRunClaims(tx);
    // A Graphile claim already in flight at the drain boundary may reach this transaction.
    if (await readHostDrain(tx)) {
      if (receipt) await deferBackgroundJob(tx, receipt);
      return { deferred: "host_drain" } as const;
    }
    const [owned] = await tx.select({ botId: threads.botId }).from(threads).where(and(eq(threads.id, scope.threadId), eq(threads.userId, scope.userId)));
    if (!owned) return undefined;
    const actorAllowed = await lockActorAccess(tx, scope.userId);
    const sourceAllowed = actorAllowed && await checkBotHookRunSource(tx, scope) && await checkMessagingRunSource(tx, scope);
    await lockThreadForWrite(tx, scope);
    if (receipt && !await lockCurrentBackgroundJob(tx, receipt)) return undefined;
    const deferForThread = async () => {
      if (receipt) await deferBusyBackgroundJob(tx, receipt, scope);
      return { deferred: "thread" } as const;
    };
    const [run] = await tx.select().from(runs).where(ownedRun(scope)).for("update");
    if (!run || run.directDispatch !== (maxInteractive !== undefined)) return undefined;
    if (run.status === "running") return deferForThread();
    if (run.status !== "queued") return "finished";
    if (!sourceAllowed || ((run.initiator === "routine" || run.taskId !== null) && !await hasActiveBotAccess(tx, { ...scope, botId: owned.botId }))) {
      await tx.update(runs).set({ stopRequestedAt: sql`clock_timestamp()` }).where(ownedRun(scope));
      return "stopping";
    }
    if (run.stopRequestedAt) return "stopping";
    await expireThreadInterrupts(tx, scope);
    const [active] = await tx.select({ id: runs.id }).from(runs).where(and(eq(runs.threadId, scope.threadId), eq(runs.status, "running"))).limit(1);
    const [pending] = await tx.select({ id: runInterrupts.id }).from(runInterrupts).where(and(eq(runInterrupts.userId, scope.userId), eq(runInterrupts.threadId, scope.threadId), eq(runInterrupts.status, "pending"))).limit(1);
    const [first] = await tx.select({ id: runs.id }).from(runs).where(and(eq(runs.threadId, scope.threadId), eq(runs.status, "queued"), isNull(runs.stopRequestedAt)))
      .orderBy(resumePriority(runs.executionIntent), asc(runs.createdAt), asc(runs.id)).limit(1);
    if (active || pending || first?.id !== run.id) return deferForThread();
    if (maxInteractive !== undefined) {
      const [count] = await tx.select({ total: sql<number>`count(*)::int` }).from(runs)
        .where(and(runningDirect, gt(runs.leaseUntil, sql`clock_timestamp()`)));
      if (count!.total >= maxInteractive) return { deferred: "host_interactive_limit" } as const;
    }
    if (run.initiator === "routine" || run.taskId !== null) {
      const [counts] = await tx.select({
        total: sql<number>`count(*)::int`,
        user: sql<number>`count(*) filter (where ${threads.userId} = ${scope.userId})::int`,
      }).from(runs).innerJoin(threads, eq(threads.id, runs.threadId))
        .where(and(eq(runs.status, "running"), or(eq(runs.initiator, "routine"), sql`${runs.taskId} is not null`)));
      if (counts!.total >= maxConcurrent || counts!.user >= 4) {
        const userLimit = counts!.user >= 4;
        if (receipt) await deferBusyBackgroundJob(tx, receipt, userLimit ? "user-routine-capacity" : "global-routine-capacity");
        return { deferred: userLimit ? "user_routine_limit" : "host_routine_limit" } as const;
      }
    }
    if (input.startup) {
      const deferred = await startupMemoryRefusal(tx, input.owner, input.startup);
      if (deferred) {
        if (receipt) await deferBackgroundJob(tx, receipt);
        return { deferred } as const;
      }
    }
    const leased = await transitionRun(tx, { ...scope, from: ["queued"], to: "leased" });
    if (!leased.ok) return deferForThread();
    const started = await transitionRun(tx, { ...scope, from: ["leased"], to: "running" });
    if (!started.ok) throw new Error("Claimed run could not enter running state");
    const [claimed] = await tx.update(runs).set({
      leaseOwner: input.owner, leaseFence: sql`${runs.leaseFence} + 1`, leaseHeartbeatAt: sql`clock_timestamp()`,
      leaseUntil: sql`clock_timestamp() + ${input.durationMs} * interval '1 millisecond'`,
      startupHostId: input.startup?.hostId ?? null,
      ...(input.trackRuntimeStart ? { executionSetupFence: sql`${runs.leaseFence} + 1` } : {}),
    }).where(and(ownedRun(scope), eq(runs.status, "running"))).returning();
    if (claimed?.taskId) await tx.update(routineTasks).set({ status: "running" }).where(and(eq(routineTasks.userId, scope.userId), eq(routineTasks.threadId, scope.threadId), eq(routineTasks.id, claimed.taskId)));
    if (claimed) await publishThreadBotChange(tx, scope);
    admitted = claimed?.createdAt;
    return claimed ? { ...scope, owner: claimed.leaseOwner!, fence: claimed.leaseFence } : deferForThread();
  });
  if (result && typeof result === "object") {
    if ("deferred" in result && result.deferred !== undefined) {
      recordAdmissionRefusal(result.deferred);
      return "busy";
    }
    if (admitted) recordRunDispatch(result, admitted, dispatched, performance.now() - started);
  }
  return result;
}

export class RunStopRequestedError extends Error {
  constructor() { super("Run stop was requested"); this.name = "RunStopRequestedError"; }
}

/** Post-run title work retains the winning fence; an expired/recovered owner cannot use it. */
export async function withCompletedRunFence<T>(db: Db, lease: RunLease, action: (tx: DbTransaction) => Promise<T>, options: { accountForCompletedCall?: boolean } = {}): Promise<T> {
  return db.transaction(async (tx) => {
    if (!options.accountForCompletedCall && !await lockActorAccess(tx, lease.userId)) throw new RunStopRequestedError();
    await lockThreadForWrite(tx, lease);
    const [run] = await tx.select({ id: runs.id }).from(runs).where(and(ownedRun(lease), eq(runs.status, "completed"), eq(runs.leaseFence, lease.fence), isNull(runs.leaseOwner))).for("update");
    if (!run) throw new RunLeaseLostError();
    return action(tx);
  });
}

/** Database changes only. An outbound call must never hold this transaction open. */
export async function withRunLease<T>(db: Db, lease: RunLease, scope: { userId: string; threadId: string | null; runId: string | null }, action: (tx: DbTransaction) => Promise<T>, options: { allowStop?: boolean } = {}): Promise<T> {
  if (lease.userId !== scope.userId || lease.threadId !== scope.threadId || lease.runId !== scope.runId) throw new RunLeaseLostError();
  return db.transaction(async (tx) => {
    await lockThreadForWrite(tx, lease);
    if (!(await hasRunLease(tx, lease, { allowStop: options.allowStop === true }))) {
      if (options.allowStop !== true && await hasRunLease(tx, lease)) throw new RunStopRequestedError();
      throw new RunLeaseLostError();
    }
    return action(tx);
  });
}

const currentLease = (lease: RunLease) => and(ownedRun(lease), eq(runs.status, "running"),
  eq(runs.leaseOwner, lease.owner), eq(runs.leaseFence, lease.fence), gt(runs.leaseUntil, sql`clock_timestamp()`));

/** Observe stop and revocation between renewals without taking a row lock. */
export async function readRunLease(db: Db, input: RunLease): Promise<{ stopRequested: boolean } | undefined> {
  const lease = RunLeaseSchema.parse(input);
  const [row] = await db.select({ stop: runs.stopRequestedAt }).from(runs).where(currentLease(lease));
  return row ? { stopRequested: row.stop !== null || !await hasActorAccess(db, lease.userId) } : undefined;
}

/** An expired lease is never revived by a delayed heartbeat. */
export async function heartbeatRunLease(db: Db, input: RunLease, durationMs: number): Promise<{ stopRequested: boolean } | undefined> {
  const lease = RunLeaseSchema.parse(input);
  if (!Number.isInteger(durationMs) || durationMs < 1000 || durationMs > 300_000) throw new Error("Invalid run lease duration");
  return db.transaction(async (tx) => {
    const [locked] = await tx.select({ id: runs.id }).from(runs).where(and(ownedRun(lease), eq(runs.leaseOwner, lease.owner), eq(runs.leaseFence, lease.fence))).for("update");
    if (!locked) return undefined;
    // Check the database clock after obtaining the row lock, including a delayed heartbeat.
    const [row] = await tx.update(runs).set({ leaseHeartbeatAt: sql`clock_timestamp()`, leaseUntil: sql`clock_timestamp() + ${durationMs} * interval '1 millisecond'` }).where(currentLease(lease)).returning({ stop: runs.stopRequestedAt });
    return row ? { stopRequested: row.stop !== null || !await hasActorAccess(tx, lease.userId) } : undefined;
  });
}

/** Missing, malformed, and foreign ids share one result; HTTP mapping remains in the service. */
export async function requestRunStop(db: Db | DbTransaction, input: RunScope): Promise<"requested" | "finished" | undefined> {
  const parsed = RunScopeSchema.safeParse(input);
  if (!parsed.success) return undefined;
  const scope = parsed.data;
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ status: runs.status, directDispatch: runs.directDispatch }).from(runs).where(ownedRun(scope)).for("update");
    if (!row) return undefined;
    if (!(["queued", "leased", "running"] as const).includes(row.status as "queued" | "leased" | "running")) return "finished";
    await tx.update(runs).set({ stopRequestedAt: sql`coalesce(${runs.stopRequestedAt}, clock_timestamp())` }).where(and(ownedRun(scope), inArray(runs.status, ["queued", "leased", "running"])));
    if (row.status === "queued" && !row.directDispatch) await wakeStoppedRoutineWaiter(tx, scope);
    await tx.execute(sql`select pg_notify(${RUN_STOP_CHANNEL}, ${scope.threadId + ":" + scope.runId})`);
    return "requested";
  });
}

/** Never sweeps live leases or replays a run which may have reached a runtime or an effect. */
export async function recoverExpiredRunLeases(db: Db, options: { batchSize?: number; maxClaims?: number; userId?: string; repair?: (events: readonly Event[], now: Date) => ThreadEventInput[]; project?: ProjectRunMessages } = {}): Promise<{ requeued: number; settled: number }> {
  const batchSize = options.batchSize ?? 100;
  const maxClaims = options.maxClaims ?? 10;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100 || !Number.isInteger(maxClaims) || maxClaims < 1 || maxClaims > 1000) throw new Error("Invalid lease recovery limits");
  if (options.userId !== undefined && !RunScopeSchema.shape.userId.safeParse(options.userId).success) throw new Error("Invalid lease recovery scope");
  const due = await db.select({ userId: threads.userId, threadId: runs.threadId, runId: runs.id, fence: runs.leaseFence }).from(runs).innerJoin(threads, eq(threads.id, runs.threadId))
    .where(and(eq(runs.status, "running"), lte(runs.leaseUntil, sql`clock_timestamp()`), options.userId ? eq(threads.userId, options.userId) : undefined)).orderBy(asc(runs.leaseUntil), asc(runs.threadId), asc(runs.id)).limit(batchSize);
  const result = { requeued: 0, settled: 0 };
  for (const scope of due) {
    const outcome = await db.transaction(async (tx) => {
      const actorAllowed = await lockActorAccess(tx, scope.userId);
      const [thread] = await tx.select({ id: threads.id }).from(threads).where(and(eq(threads.id, scope.threadId), eq(threads.userId, scope.userId))).for("update");
      if (!thread) return;
      const [run] = await tx.select().from(runs).where(and(ownedRun(scope), eq(runs.status, "running"), eq(runs.leaseFence, scope.fence), lte(runs.leaseUntil, sql`clock_timestamp()`))).for("update");
      if (!run) return;
      const [event] = await tx.select({ id: events.id }).from(events).where(and(eq(events.threadId, scope.threadId), eq(events.runId, scope.runId))).orderBy(events.seq).limit(1);
      const effectScope = and(eq(externalEffects.userId, scope.userId), eq(externalEffects.threadId, scope.threadId), or(eq(externalEffects.runId, scope.runId), eq(externalEffects.executedRunId, scope.runId)));
      const [effect] = await tx.select({ id: externalEffects.id }).from(externalEffects).where(effectScope).limit(1);
      const [time] = await tx.execute<{ now: Date }>(sql`select clock_timestamp() as now`);
      const now = new Date(time!.now);
      const job = { name: "run.continue" as const, payload: { userId: scope.userId, threadId: scope.threadId, runId: scope.runId } };
      // Admission frames can already exist before the worker sends work to any runtime.
      const allowsAdmissionFrames = run.directDispatch || (run.executionSetupFence === run.leaseFence && run.executionIntent?.admitted === true);
      const [progress] = allowsAdmissionFrames && !run.executionStartedAt ? await tx.select({ id: events.id }).from(events)
        .where(and(eq(events.threadId, scope.threadId), eq(events.runId, scope.runId),
          notInArray(events.type, ["RUN_STARTED", MESSAGE_LINKED_EVENT]))).orderBy(events.seq).limit(1) : [];
      const pristine = !run.executionStartedAt && (allowsAdmissionFrames ? !progress : !event);
      if (actorAllowed && pristine && !effect && run.executionIntent !== null && !run.stopRequestedAt && run.leaseFence < maxClaims) {
        // running -> leased -> queued follows the existing run state machine.
        await transitionRun(tx, { ...scope, from: ["running"], to: "leased" });
        await transitionRun(tx, { ...scope, from: ["leased"], to: "queued" });
        if (run.taskId) await tx.update(routineTasks).set({ status: "queued" }).where(and(eq(routineTasks.userId, scope.userId), eq(routineTasks.threadId, scope.threadId), eq(routineTasks.id, run.taskId)));
        // A new revision also replaces a Graphile job still locked by the dead worker.
        if (!run.directDispatch) await stageBackgroundJob(tx, { job, availableAt: now });
        if (run.initiator === "routine" || run.taskId !== null) await wakeRoutineCapacityWaiters(tx, scope.userId);
        await publishThreadBotChange(tx, scope);
        return "requeued" as const;
      }
      await tx.update(externalEffects).set({ status: "uncertain", updatedAt: now }).where(and(effectScope, eq(externalEffects.status, "executing")));
      const cancelled = run.stopRequestedAt !== null || !actorAllowed;
      const protectedRequest = run.executionIntent && !cancelled && !run.botMessage ? await pendingRunSecretRequest(tx, scope) : undefined;
      const settled = await transitionRun(tx, { ...scope, from: ["running"],
        to: protectedRequest ? "waiting_input" : cancelled ? "cancelled" : "failed", finishedAt: now });
      if (!settled.ok) return;
      await cancelRunCliApprovals(tx, scope, protectedRequest?.id);
      if (protectedRequest) await releaseChatSteers(tx, scope);
      if (run.taskId) await tx.update(routineTasks).set({ status: "finished" }).where(and(eq(routineTasks.userId, scope.userId), eq(routineTasks.threadId, scope.threadId), eq(routineTasks.id, run.taskId)));
      const history = await tx.select().from(events).where(and(eq(events.threadId, scope.threadId), eq(events.runId, scope.runId))).orderBy(events.seq);
      const logged = await logRunEvents(tx, { ...scope, createdAt: now, project: options.project ?? (() => []), events: taskNoticeTerminalEvents(settled.run, [
        ...(!event ? [{ runId: scope.runId, type: "RUN_STARTED", payload: { type: "RUN_STARTED", threadId: scope.threadId, runId: scope.runId, input: { threadId: scope.threadId, runId: scope.runId, messages: [] } } }] : []),
        ...(options.repair?.(history, now) ?? []),
        protectedRequest
          ? { runId: scope.runId, type: "RUN_FINISHED", payload: { type: "RUN_FINISHED", threadId: scope.threadId, runId: scope.runId } }
          : { runId: scope.runId, type: "RUN_ERROR", payload: { type: "RUN_ERROR", code: cancelled ? "cancelled" : "interrupted", message: cancelled ? "The run was cancelled." : INTERRUPTED_RUN_ERROR_MESSAGE } },
      ]) });
      await recordTerminalReply(tx, scope, settled.run, logged);
      if (!run.directDispatch) await cancelBackgroundJob(tx, job);
      if (!protectedRequest) await stageRunOutcome(tx, scope.userId, settled.run, "running");
      else {
        await settleTaskContinuation(tx, scope.userId, settled.run);
        if (run.initiator === "routine" || run.taskId !== null) await wakeRoutineCapacityWaiters(tx, scope.userId);
      }
      await tx.execute(sql`select pg_notify(${RUN_EVENT_CHANNEL}, ${scope.threadId})`);
      await publishThreadBotChange(tx, scope);
      return "settled" as const;
    });
    if (outcome) result[outcome]++;
  }
  return result;
}

/** Stop before execution gets a terminal envelope without inserting a routine prompt into a busy thread. */
export async function settleQueuedRunStop(db: Db, scope: RunScope, receipt?: JobReceipt): Promise<boolean> {
  if (receipt && (receipt.userId !== scope.userId || receipt.key !== backgroundJobKey({ name: "run.continue", payload: scope }))) return false;
  return db.transaction(async (tx) => {
    await lockThreadForWrite(tx, scope);
    if (receipt && !await lockCurrentBackgroundJob(tx, receipt)) return false;
    const [run] = await tx.select().from(runs).where(and(ownedRun(scope), eq(runs.status, "queued"))).for("update");
    const [active] = run?.stopRequestedAt
      ? await tx.select({ id: runs.id }).from(runs).where(and(eq(runs.threadId, scope.threadId), eq(runs.status, "running"))).limit(1)
      : [];
    if (!run?.stopRequestedAt || active) {
      if (receipt) await deferBusyBackgroundJob(tx, receipt, scope);
      return false;
    }
    const now = new Date();
    const settled = await transitionRun(tx, { ...scope, from: ["queued"], to: "cancelled", finishedAt: now });
    if (!settled.ok) return false;
    const [started] = await tx.select({ id: events.id }).from(events).where(and(eq(events.threadId, scope.threadId), eq(events.runId, scope.runId))).orderBy(events.seq).limit(1);
    await insertEvents(tx, { threadId: scope.threadId, createdAt: now, events: taskNoticeTerminalEvents(settled.run, [
      ...(!started ? [{ runId: scope.runId, type: "RUN_STARTED", payload: { type: "RUN_STARTED", threadId: scope.threadId, runId: scope.runId, input: { threadId: scope.threadId, runId: scope.runId, messages: [] } } }] : []),
      { runId: scope.runId, type: "RUN_ERROR", payload: { type: "RUN_ERROR", code: "cancelled", message: "The run was cancelled." } },
    ]) });
    await stageRunOutcome(tx, scope.userId, settled.run);
    if (run.taskId) await tx.update(routineTasks).set({ status: "finished" }).where(and(eq(routineTasks.userId, scope.userId), eq(routineTasks.threadId, scope.threadId), eq(routineTasks.id, run.taskId)));
    await publishThreadBotChange(tx, scope);
    return true;
  });
}
