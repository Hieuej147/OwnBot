import { commitBotMemoryChanges, discardRunMemoryChanges, setThreadMemoryDelivered } from "./bot-memories.ts";
import { cancelRunCliApprovals } from "./cli-approvals.ts";
import { DrizzleQueryError, and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { ActionIntent, BotMessageOrigin, ContextCompactionState, InitiatorKind, MemoryContext, RunActivitySource, RunStatus, SkillApprovalPreview } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { RUNS_ONE_RUNNING_PER_THREAD, channelTasks, events, externalEffects, routineTasks, runs, tasks, threads, type Event, type Run } from "../schema.ts";
import { recordEffect } from "./effects.ts";
import { type ThreadEventInput, insertEvents, taskNoticeTerminalEvents } from "./events.ts";
import { insertInterruptInTransaction, pendingRunSecretRequest } from "./interrupts.ts";
import { type RunBatch, lockRunStatus, logRunEvents } from "./run-batch.ts";
import { lockThreadForWrite } from "./threads.ts";
import { recordTerminalReply } from "./thread-read-state.ts";
import { stageRunOutcome } from "./run-outcome.ts";
import { settleTaskContinuation } from "./task-continuations.ts";
import { recordTaskNeedsInput } from "./task-reports.ts";
import { notifyRoutineOutcome } from "./notifications.ts";
import { recordMemoryReviewTurn } from "./memory-review.ts";
import { releaseChatSteers } from "./chat-queue.ts";
import { lockActorAccess } from "./actor-access.ts";
import { publishThreadBotChange } from "./host-access.ts";
import { wakeRoutineCapacityWaiters } from "./job-outbox.ts";

/** The thread already has a running run: a second one was refused and nothing was written. */
export class ThreadBusyError extends Error {
  constructor(readonly threadId: string) {
    super(`thread ${threadId} already has a running run`);
    this.name = "ThreadBusyError";
  }
}

/** The thread already has a run with this id: nothing was written. */
export class RunIdTakenError extends Error {
  constructor(readonly threadId: string, readonly runId: string) {
    super(`thread ${threadId} already has run ${runId}`);
    this.name = "RunIdTakenError";
  }
}

/** Whether `error` is Postgres unique_violation (23505) on the index or constraint `name`. */
function isUniqueViolation(error: unknown, name: string): boolean {
  const cause = error instanceof DrizzleQueryError ? error.cause : error;
  if (typeof cause !== "object" || cause === null) return false;
  const { code, constraint_name } = cause as { code?: unknown; constraint_name?: unknown };
  return code === "23505" && constraint_name === name;
}

/**
 * Inserts a run. A running run on a thread that already has one violates
 * runs_one_running_per_thread (23505): ThreadBusyError.
 */
export async function createRun(
  db: Db | DbTransaction,
  input: { id?: string; threadId: string; status?: RunStatus; initiator?: InitiatorKind; taskId?: string; botMessage?: BotMessageOrigin },
): Promise<Run> {
  try {
    const [run] = await db
      .insert(runs)
      .values({
        threadId: input.threadId,
        status: input.status ?? "queued",
        initiator: input.initiator ?? "person",
        botMessage: input.botMessage,
        ...(input.id !== undefined ? { id: input.id } : {}),
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      })
      .returning();
    return run!;
  } catch (error) {
    if (isUniqueViolation(error, RUNS_ONE_RUNNING_PER_THREAD)) throw new ThreadBusyError(input.threadId);
    if (input.id !== undefined && isUniqueViolation(error, "runs_thread_id_id_pk")) throw new RunIdTakenError(input.threadId, input.id);
    throw error;
  }
}

export type TransitionRunResult =
  | { ok: true; run: Run }
  | { ok: false; current: RunStatus | null };

/**
 * Compare-and-set run transition: sets `to` only while the run's status is one of `from` (the
 * caller names the sources it means, a subset of transitionSources(to) from @ownbot/core).
 * Concurrent writers serialize on the row lock and re-check the status, so of two racing terminals
 * exactly one wins. On a miss nothing is written and `current` is the status found (null when the
 * run is not in that thread).
 */
export async function transitionRun(
  db: Db | DbTransaction,
  input: {
    threadId: string;
    runId: string;
    from: readonly RunStatus[];
    to: RunStatus;
    finishedAt?: Date | null;
  },
): Promise<TransitionRunResult> {
  const where = and(eq(runs.threadId, input.threadId), eq(runs.id, input.runId));
  const [run] = await db.update(runs)
    .set({ status: input.to, finishedAt: input.finishedAt ?? null,
      ...(input.to === "running" || input.to === "leased" ? {} : { leaseOwner: null, leaseUntil: null, startupHostId: null }),
    })
    .where(and(where, inArray(runs.status, [...input.from]))).returning();
  if (run) return { ok: true, run };
  const [current] = await db.select({ status: runs.status }).from(runs).where(where).limit(1);
  return { ok: false, current: current?.status ?? null };
}

/** A tool call the run stopped to ask about (policy "ask"): its interrupt and its intended effect. */
export interface PendingApproval {
  /** The Interrupt.id the terminal frame carries. */
  interruptId: string;
  toolCallId: string;
  /** The assistant message holding the call. */
  anchorMessageId: string;
  expiresAt: Date;
  tool: string;
  /** A connector tool's own name, when `tool` may be a shortened one. */
  originalToolName?: string;
  intent: ActionIntent;
  argsFingerprint: string;
  /** The action.decided row of the "ask" (or "hand_off"). */
  decidedAuditId: string;
  /** A hand-off: the person does it themselves, for this reason. */
  handOffReason?: string;
  skillPreview?: SkillApprovalPreview;
}

/**
 * A tool call of a bot's external agent the agent asked to approve: OwnBot keeps the
 * agent's id to answer with, has no effect for it (it runs nothing) and never asks the policy.
 */
export interface PendingRemoteApproval {
  /** The Interrupt.id the terminal frame carries (OwnBot's). */
  interruptId: string;
  /** The agent's own Interrupt.id. */
  remoteInterruptId: string;
  toolCallId: string;
  /** The assistant message holding the call. */
  anchorMessageId: string;
  expiresAt: Date;
  subagentRunId?: string;
  parentSubagentRunId?: string;
  parentToolCallId?: string;
}

export type FinishRunResult =
  | { ok: true; run: Run; events: Event[] }
  | { ok: false; current: RunStatus | null };

/**
 * Settles a run and logs its terminal events in one transaction holding the thread row lock: the
 * events are written only when the compare-and-set wins, so the log holds exactly one terminal per
 * run and it always agrees with runs.status. The events share `finishedAt` as created_at. With
 * `batch`, the run's pending frames are logged before the events and the content of the run's
 * messages they touch is rebuilt; a lost compare-and-set drops them too.
 */
export async function finishRun(
  db: Db,
  input: {
    threadId: string;
    userId: string;
    runId: string;
    from: readonly RunStatus[];
    to: RunStatus;
    finishedAt: Date;
    events: readonly ThreadEventInput[];
    batch?: RunBatch;
    /** The session checkpoint of this turn, written only if its terminal wins. */
    memoryDelivered?: MemoryContext | null;
    contextCompaction?: ContextCompactionState | null;
    semanticMemoryEnabled?: boolean;
    remoteMemoryReview?: boolean;
    preserveSecretRequest?: boolean;
    /** to = waiting_input: what the run waits for, recorded with the terminal. */
    approvals?: { botId: string; pending: readonly PendingApproval[]; remote?: readonly PendingRemoteApproval[] };
  },
): Promise<FinishRunResult> {
  return db.transaction(async (tx) => {
    await lockThreadForWrite(tx, input);
    const current = await lockRunStatus(tx, { threadId: input.threadId, runId: input.runId, lease: input.batch?.lease });
    if (current === null || !input.from.includes(current)) return { ok: false, current };
    if (!await lockActorAccess(tx, input.userId)) {
      input = {
        ...input,
        to: "cancelled",
        approvals: undefined,
        preserveSecretRequest: false,
        memoryDelivered: undefined,
        contextCompaction: undefined,
        batch: input.batch && { ...input.batch, pending: input.batch.pending.filter((event) => event.type === "RUN_STARTED") },
        events: [{ runId: input.runId, type: "RUN_ERROR", payload: { type: "RUN_ERROR", code: "cancelled", message: "The run was cancelled." } }],
      };
    }
    const protectedRequest = input.preserveSecretRequest && input.batch?.lease && await pendingRunSecretRequest(tx, input);
    if (protectedRequest) {
      const events = input.events.map((event) => event.type === "RUN_ERROR" ? { runId: input.runId, type: "RUN_FINISHED",
        payload: { type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId } } : event);
      input = { ...input, to: "waiting_input", events };
      await cancelRunCliApprovals(tx, input, protectedRequest.id);
      await tx.update(externalEffects).set({ status: "uncertain", updatedAt: input.finishedAt }).where(and(eq(externalEffects.userId, input.userId),
        eq(externalEffects.threadId, input.threadId), or(eq(externalEffects.runId, input.runId), eq(externalEffects.executedRunId, input.runId)),
        eq(externalEffects.status, "executing")));
    }
    const result = await transitionRun(tx, input);
    if (!result.ok) return result;
    if (input.memoryDelivered !== undefined) await setThreadMemoryDelivered(tx, { ...input, delivered: input.memoryDelivered });
    if (input.contextCompaction !== undefined) await tx.update(threads).set({ contextCompaction: input.contextCompaction })
      .where(and(eq(threads.id, input.threadId), eq(threads.userId, input.userId)));
    if (["completed", "cancelled", "failed"].includes(input.to)) {
      if (current === "running") await cancelRunCliApprovals(tx, input);
      if (input.batch?.lease) {
        // A terminal may win before an aborted parallel effect's result is known. Never leave that
        // effect executing after its run lost the authority to write the result.
        await tx.update(externalEffects).set({ status: "uncertain", updatedAt: input.finishedAt }).where(and(eq(externalEffects.userId, input.userId), eq(externalEffects.threadId, input.threadId), or(eq(externalEffects.runId, input.runId), eq(externalEffects.executedRunId, input.runId)), eq(externalEffects.status, "executing")));
      }
    }
    if (result.run.taskId) await tx.update(routineTasks).set({ status: "finished" }).where(and(eq(routineTasks.id, result.run.taskId), eq(routineTasks.userId, input.userId), eq(routineTasks.threadId, input.threadId)));
    const { batch } = input;
    const frames = taskNoticeTerminalEvents(result.run, input.events);
    const logged = batch
      ? await logRunEvents(tx, {
          threadId: input.threadId,
          userId: input.userId,
          runId: input.runId,
          events: [...batch.pending.map((event) => ({ ...event, runId: input.runId })), ...frames],
          project: batch.project,
          projectSinceSeq: batch.projectSinceSeq,
          createdAt: input.finishedAt,
        })
      : await insertEvents(tx, { threadId: input.threadId, events: frames, createdAt: input.finishedAt });
    await recordTerminalReply(tx, input, result.run, logged);
    for (const approval of input.approvals?.pending ?? []) {
      const scope = { userId: input.userId, botId: input.approvals!.botId, threadId: input.threadId, runId: input.runId };
      const effect = await recordEffect(tx, {
        ...scope,
        toolCallId: approval.toolCallId,
        tool: approval.tool,
        intent: approval.intent,
        argsFingerprint: approval.argsFingerprint,
        status: "intended",
        decidedAuditId: approval.decidedAuditId,
      });
      // A call id seen twice in one run: the second is never asked about (rolls the terminal back).
      if (effect.status !== "created") throw new Error(`tool call ${approval.toolCallId} already has an effect`);
      await insertInterruptInTransaction(tx, {
        ...scope,
        id: approval.interruptId,
        kind: approval.handOffReason ? "hand_off" : "approval_required",
        reason: "tool_call",
        ...(approval.handOffReason ? { handOffReason: approval.handOffReason } : {}),
        ...(approval.skillPreview ? { skillPreview: approval.skillPreview } : {}),
        toolCallId: approval.toolCallId,
        ...(approval.originalToolName ? { originalToolName: approval.originalToolName } : {}),
        anchorMessageId: approval.anchorMessageId,
        effectId: effect.effect.id,
        expiresAt: approval.expiresAt,
      });
    }
    for (const approval of input.approvals?.remote ?? []) {
      await insertInterruptInTransaction(tx, {
        userId: input.userId,
        botId: input.approvals!.botId,
        threadId: input.threadId,
        runId: input.runId,
        id: approval.interruptId,
        kind: "remote_approval",
        origin: "remote",
        remoteInterruptId: approval.remoteInterruptId,
        subagentRunId: approval.subagentRunId ?? null,
        parentSubagentRunId: approval.parentSubagentRunId ?? null,
        parentToolCallId: approval.parentToolCallId ?? null,
        reason: "tool_call",
        toolCallId: approval.toolCallId,
        anchorMessageId: approval.anchorMessageId,
        effectId: null,
        expiresAt: approval.expiresAt,
      });
    }
    if (input.to === "waiting_input") await releaseChatSteers(tx, input);
    if (input.to === "waiting_takeover") await recordTaskNeedsInput(tx, input);
    // The bot's memory changes of this turn take effect only if it completed.
    if (input.to === "completed") {
      const changes = await commitBotMemoryChanges(tx, input);
      const terminal = logged.at(-1);
      if (terminal?.type === "RUN_FINISHED" && !result.run.executionIntent?.compactContext) {
        await recordMemoryReviewTurn(tx, { ...input, run: result.run, terminalSeq: terminal.seq, changedMemory: changes.length > 0 });
      }
    }
    else if (["failed", "cancelled"].includes(input.to)) await discardRunMemoryChanges(tx, input);
    if (["completed", "failed", "cancelled"].includes(input.to)) await stageRunOutcome(tx, input.userId, result.run, current);
    else if (input.to === "waiting_input" || input.to === "waiting_takeover") {
      await settleTaskContinuation(tx, input.userId, result.run);
      if (result.run.initiator === "routine" || result.run.taskId !== null) {
        await notifyRoutineOutcome(tx);
        if (current === "running") await wakeRoutineCapacityWaiters(tx, input.userId);
      }
    }
    // A reply can finish long after its message row was inserted.
    await tx.update(threads).set({ updatedAt: sql`greatest(${threads.updatedAt}, clock_timestamp())` })
      .where(and(eq(threads.id, input.threadId), eq(threads.userId, input.userId)));
    await publishThreadBotChange(tx, input);
    return { ...result, events: logged };
  });
}

/**
 * At startup, before serving: a run still running died with the previous process, so it fails.
 * Per thread, in one transaction holding the thread row lock, each such run goes running -> failed
 * by compare-and-set and gets `events(run)` logged after the thread's last seq. Streams the run
 * left open are not closed: RUN_ERROR may end a run at any point (@ag-ui/client verify.ts:952-956).
 * Use only when no other executor can still write these runs.
 * Returns how many runs were settled; a second call settles none.
 */
export async function settleRunningRuns(
  db: Db,
  input: {
    finishedAt: Date;
    events: (run: { threadId: string; runId: string }) => readonly ThreadEventInput[];
  },
): Promise<number> {
  const owners = await db
    .selectDistinct({ threadId: runs.threadId, userId: threads.userId })
    .from(runs)
    .innerJoin(threads, eq(runs.threadId, threads.id))
    .where(eq(runs.status, "running"));
  let settled = 0;
  for (const owner of owners) {
    settled += await db.transaction(async (tx) => {
      await lockThreadForWrite(tx, owner);
      const running = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.threadId, owner.threadId), eq(runs.status, "running")))
        .orderBy(asc(runs.createdAt), asc(runs.id));
      let count = 0;
      for (const run of running) {
        const result = await transitionRun(tx, {
          threadId: owner.threadId,
          runId: run.id,
          from: ["running"],
          to: "failed",
          finishedAt: input.finishedAt,
        });
        if (!result.ok) continue;
        await cancelRunCliApprovals(tx, { ...owner, runId: run.id });
        if (result.run.taskId) await tx.update(routineTasks).set({ status: "finished" }).where(and(eq(routineTasks.id, result.run.taskId), eq(routineTasks.userId, owner.userId), eq(routineTasks.threadId, owner.threadId)));
        const events = input.events({ threadId: owner.threadId, runId: run.id });
        const logged = await insertEvents(tx, {
          threadId: owner.threadId,
          events: taskNoticeTerminalEvents(result.run, events.map((event) => ({ ...event, runId: run.id }))),
          createdAt: input.finishedAt,
        });
        await recordTerminalReply(tx, owner, result.run, logged);
        await stageRunOutcome(tx, owner.userId, result.run, "running");
        count += 1;
      }
      if (count) await publishThreadBotChange(tx, owner);
      return count;
    });
  }
  return settled;
}

export async function getRunForUser(
  db: Db,
  input: { runId: string; userId: string },
): Promise<Run | undefined> {
  const [run] = await db
    .select({ run: runs })
    .from(runs)
    .innerJoin(threads, eq(runs.threadId, threads.id))
    .where(and(eq(runs.id, input.runId), eq(threads.userId, input.userId)))
    .limit(1);
  return run?.run;
}

/** Ids of the user's thread's running runs (at most one while one process serves the thread). */
export async function listRunningRunIds(db: Db | DbTransaction, input: { threadId: string; userId: string }): Promise<string[]> {
  const rows = await db
    .select({ id: runs.id })
    .from(runs)
    .innerJoin(threads, eq(runs.threadId, threads.id))
    .where(and(eq(runs.threadId, input.threadId), eq(threads.userId, input.userId), eq(runs.status, "running")));
  return rows.map((row) => row.id);
}

/**
 * The run `runId` of the user's thread `threadId`; undefined when the thread is not the user's or
 * has no such run (a run id is unique only within its thread).
 */
export async function getRunForThreadUser(
  db: Db | DbTransaction,
  input: { threadId: string; runId: string; userId: string },
): Promise<Run | undefined> {
  const [run] = await db
    .select({ run: runs })
    .from(runs)
    .innerJoin(threads, eq(runs.threadId, threads.id))
    .where(and(eq(runs.threadId, input.threadId), eq(runs.id, input.runId), eq(threads.userId, input.userId)))
    .limit(1);
  return run?.run;
}

export async function getLatestRunForThread(
  db: Db | DbTransaction,
  input: { threadId: string },
): Promise<Run | undefined> {
  const [run] = await db
    .select()
    .from(runs)
    .where(eq(runs.threadId, input.threadId))
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(1);
  return run;
}

/** Origin and start time for the selected runs, keyed by both thread and run. */
export async function listRunActivityDetails(db: Db, userId: string, selected: readonly { threadId: string; runId: string }[]) {
  if (selected.length === 0) return [];
  const ids = sql.join(selected.map(({ threadId, runId }) => sql`(${threadId}::uuid, ${runId}::uuid)`), sql`, `);
  return db.select({
    threadId: runs.threadId,
    startedAt: runs.createdAt,
    source: sql<RunActivitySource | null>`case
      when ${runs.initiator} = 'routine' or ${runs.taskId} is not null
        or ${channelTasks.rootInitiator} = 'routine' or ${tasks.source} = 'routine' then 'routine'
      when ${channelTasks.id} is not null or ${tasks.source} = 'bot' or ${runs.botMessage} <> 'null'::jsonb then 'handoff'
    end`,
  }).from(runs)
    .innerJoin(threads, and(eq(threads.id, runs.threadId), eq(threads.userId, userId)))
    .leftJoin(channelTasks, and(eq(channelTasks.userId, threads.userId), eq(channelTasks.executionThreadId, runs.threadId),
      eq(channelTasks.runId, runs.id), eq(channelTasks.status, "admitted")))
    .leftJoin(tasks, and(eq(tasks.userId, threads.userId), eq(tasks.executionThreadId, runs.threadId)))
    .where(sql`(${runs.threadId}, ${runs.id}) in (values ${ids})`);
}

/** Call after checking thread membership in the same snapshot as the history projection. */
export async function getLatestRunFailureForThread(tx: DbTransaction, input: { threadId: string; reset?: { resetSeq: number; clearedAt: string } | undefined }) {
  const run = await getLatestRunForThread(tx, input);
  if (run?.status !== "failed" || run.executionIntent?.taskReports?.notice) return undefined;
  const [event] = await tx.select({ type: events.type, payload: events.payload, seq: events.seq })
    .from(events)
    .where(and(eq(events.threadId, input.threadId), eq(events.runId, run.id), eq(events.type, "RUN_ERROR")))
    .orderBy(desc(events.seq)).limit(1);
  if (input.reset && (event ? event.seq <= input.reset.resetSeq : run.createdAt <= new Date(input.reset.clearedAt))) return undefined;
  return { runId: run.id, event };
}
