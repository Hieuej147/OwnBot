import { type Db, type RoutineScope, createDb, ThreadBusyError, claimRoutineJob, claimScheduleFire, dispatchScheduleFire, finishRoutineJob, getBotForUser, getThreadForUser, offerDueSchedule, recordCoalescedBatch, scheduleOwners } from "@ownbot/db";
import { env } from "@ownbot/runner/env.ts";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import { ROUTINE_MIN_INTERVAL_MS, nextRoutineRun } from "@ownbot/runner/services/schedule-timing.ts";
import { RunRefusedError, type RunExecutorDeps, startRun } from "@ownbot/runner/executor/run-executor.ts";
import type { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { testDatabaseUrl } from "./test-database.ts";

export function createScheduleWorker(deps: RunExecutorDeps & { runs: RunRegistry }, options: {
  now?: () => Date;
  /** Test-only scope for legacy characterization. */
  userIds?: RoutineScope;
  beforeRunStart?: () => Promise<void>;
  scratchUrl?: string;
} = {}): { start(): void; stop(): Promise<void>; sweep(): Promise<void> } {
  let timer: ReturnType<typeof setInterval> | undefined;
  let active: Promise<void> | undefined;
  const failed = (error: unknown, scheduleId?: string): void => logEvent({ event: "schedule.failed", ...(scheduleId ? { scheduleId } : {}), errorName: error instanceof Error ? error.name : "Error" });
  /**
   * One user's due routines, ledger and jobs. Each step stands alone: a row that cannot be handled
   * is marked failed (or dropped, for a ledger) and logged, and the rest of the sweep goes on.
   */
  const sweepUser = async (userId: string, dispatchDb: Db): Promise<void> => {
    try {
      for (let i = 0; i < 50; i++) {
        const offered = await offerDueSchedule(deps.db, { userId, now: options.now?.(), minIntervalMs: ROUTINE_MIN_INTERVAL_MS, next: nextRoutineRun });
        if (!offered) break;
        if (offered.invalid) logEvent({ event: "schedule.failed", scheduleId: offered.scheduleId, errorName: "InvalidScheduleError" });
        if (offered.tooFrequent > 0) logEvent({ event: "schedule.skipped", scheduleId: offered.scheduleId, reason: "too_frequent", count: offered.tooFrequent });
      }
    } catch (error) { failed(error); }
    try {
      const coalesced = await recordCoalescedBatch(deps.db, { userId, next: nextRoutineRun });
      if (coalesced?.failed) logEvent({ event: "schedule.failed", scheduleId: coalesced.scheduleId, errorName: "CoalescedLedgerError" });
      if (coalesced && coalesced.count > 0) logEvent({ event: "schedule.skipped", scheduleId: coalesced.scheduleId, reason: "coalesced", count: coalesced.count });
    } catch (error) { failed(error); }
    for (let i = 0; i < 50; i++) {
      let claimed: Awaited<ReturnType<typeof claimRoutineJob>>;
      try { claimed = await claimRoutineJob(deps.db, { userId, now: options.now?.() }); }
      catch (error) { failed(error); break; }
      if (!claimed) break;
      if (claimed.state === "exhausted") { logEvent({ event: "schedule.failed", errorName: "AttemptsExhausted" }); continue; }
      if (claimed.state === "failed") { logEvent({ event: "schedule.failed", errorName: "RoutineJobError" }); continue; }
      const job = claimed;
      let scheduleId: string | undefined;
      try {
        const claim = await claimScheduleFire(deps.db, { userId, runId: job.runId, now: options.now?.() });
        if (claim === "settled") { await finishRoutineJob(deps.db, { userId, id: job.id, token: job.token, result: "finished", now: options.now?.() }); continue; }
        if (!claim) { await finishRoutineJob(deps.db, { userId, id: job.id, token: job.token, result: "retry" }); continue; }
        scheduleId = claim.schedule.id;
        const result = await dispatchScheduleFire(dispatchDb, { claim, now: options.now?.(), maxConcurrent: env.routines.maxConcurrent, scope: options.userIds, start: async (schedule) => {
          const bot = await getBotForUser(deps.db, { userId, botId: schedule.botId });
          const thread = await getThreadForUser(deps.db, { userId, threadId: schedule.threadId });
          if (!bot || bot.archivedAt || bot.runtimeKind !== "cli" || !thread || thread.archivedAt) return "failed";
          await options.beforeRunStart?.();
          try {
            await startRun(deps, { actorId: userId, bot: { ...bot, modelId: job.modelId ?? bot.modelId }, thinkingLevel: job.thinkingLevel ?? undefined, untrustedPayload: job.untrustedPayload ?? undefined, thread, runId: claim.runId, initiator: "routine", queuedRoutine: true, userMessages: [{ id: crypto.randomUUID(), text: job.prompt }] });
            return "started";
          } catch (error) {
            if (error instanceof ThreadBusyError) return "busy";
            if (error instanceof RunRefusedError && error.reason === "interrupt_pending") return "interrupt_pending";
            return "failed";
          }
        } });
        if (result.outcome === "contended") {
          await finishRoutineJob(deps.db, { userId, id: job.id, token: job.token, result: "requeue", now: options.now?.() });
          continue;
        }
        if (result.outcome === "deferred") {
          logEvent({ event: "schedule.deferred", scheduleId: claim.schedule.id, reason: result.reason });
          await finishRoutineJob(deps.db, { userId, id: job.id, token: job.token, result: "requeue", now: options.now?.() });
          continue;
        }
        const { outcome } = result;
        if (outcome === "fired") logEvent({ event: "schedule.fired", scheduleId: claim.schedule.id, runId: claim.runId });
        else if (outcome === "failed") logEvent({ event: "schedule.failed", scheduleId: claim.schedule.id, errorName: "ScheduleDispatchError" });
        else if (outcome !== "lost") logEvent({ event: "schedule.skipped", scheduleId: claim.schedule.id, reason: outcome });
        await finishRoutineJob(deps.db, { userId, id: job.id, token: job.token, result: outcome === "lost" ? "retry" : "finished", now: options.now?.() });
      } catch (error) {
        // The job keeps its lease and attempt: it is retried after the lease, then settled as exhausted.
        failed(error, scheduleId);
      }
    }
  };
  const sweep = async (): Promise<void> => {
    // The legacy dispatcher calls the executor while its fire transaction is open.
    const dispatch = createDb(options.scratchUrl ?? testDatabaseUrl());
    try {
      for (const userId of await scheduleOwners(deps.db, options.userIds)) {
        await sweepUser(userId, dispatch.db);
      }
    } finally {
      await dispatch.close();
    }
  };
  const tick = (): void => {
    if (active) return;
    active = sweep().catch((error: unknown) => { logEvent({ event: "schedule.failed", errorName: error instanceof Error ? error.name : "Error" }); }).finally(() => { active = undefined; });
  };
  return {
    sweep,
    start(): void { if (timer) return; tick(); timer = setInterval(tick, 30_000); timer.unref(); },
    async stop(): Promise<void> { if (timer) clearInterval(timer); timer = undefined; await active; },
  };
}
