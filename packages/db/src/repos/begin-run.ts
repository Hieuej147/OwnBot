import { getThreadTask, reopenTaskForReply } from "./task-activity.ts";
import { lockActorAccess } from "./actor-access.ts";
import { botAccessCondition, publishThreadBotChange } from "./host-access.ts";
import { and, eq, inArray, lte, or, sql } from "drizzle-orm";
import { type ActionIntent, type Attachment, type AuditTarget, type BotMessageOrigin, type InitiatorKind, REMOTE_AGENT_TOOL, type RoutineHookPayload, type ThinkingLevel, storedCallTarget } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { type Run, type RunInterrupt, auditEvents, bots, externalEffects, messages, routineTasks, runInterrupts, runs } from "../schema.ts";
import { insertAuditEvent } from "./audit.ts";
import { cancelCliApproval } from "./cli-approvals.ts";
import { transitionEffect } from "./effects.ts";
import { settleInterruptInTransaction } from "./interrupts.ts";
import { createRun, transitionRun } from "./runs.ts";
import { lockThreadForWrite } from "./threads.ts";
import { publishSettledDeliveryChanges, stageRunOutcome } from "./run-outcome.ts";
import { inheritChannelTaskRun } from "./channel-tasks.ts";
import { keepChatAttachments } from "./chat-uploads.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A person's answer to one pending interrupt: approved or rejected (AG-UI
 * status "resolved" with {approved}), or cancelled (status "cancelled": the approval is dropped,
 * not rejected — no action.rejected row).
 */
export interface ResumeAnswer {
  interruptId: string;
  answer: "approved" | "rejected" | "cancelled";
}

/** A tool call a resumed run answers, with the arguments the server stored (never the client's). */
export interface ResumedCall {
  interruptId: string;
  answer: ResumeAnswer["answer"];
  /** The run that stopped for it. */
  interruptedRunId: string;
  toolCallId: string;
  tool: string;
  intent: ActionIntent;
  /** The call's arguments as stored in its assistant message (JSON text). */
  arguments: string;
  argsFingerprint: string;
  effectId: string;
  /** The action.approved row; null unless approved. */
  approvedAuditId: string | null;
  /** What the ask row said the call acts on; null unless approved. */
  approvedTarget: AuditTarget | null;
  /** A hand-off: nothing runs; approved means the person did it themselves. */
  handOff: boolean;
}

/**
 * An answer to an external agent's own approval (remote_approval): the new run forwards it
 * to the agent under the agent's interrupt id. Nothing of OwnBot runs on it.
 */
export interface RemoteResumed {
  /** OwnBot's interrupt id (the one the client answered). */
  interruptId: string;
  remoteInterruptId: string;
  answer: ResumeAnswer["answer"];
  interruptedRunId: string;
  toolCallId: string;
  parentToolCallId: string | null;
  subagentRunId: string | null;
}

/**
 * Why a run was not opened; nothing but lazy expiry was written.
 * - interrupt_pending: the thread waits for answers the request does not give (all of them).
 * - unknown_interrupt: an answer names no interrupt of this thread of this user.
 * - interrupt_resolved: an answer names an interrupt already answered or dropped.
 * - interrupt_expired: an answer names an interrupt past its expires_at.
 * - interrupt_invalid: the stored tool call no longer matches what was asked about.
 * - thread_busy: the thread has a running run.
 */
export type BeginRunRefusal =
  | "interrupt_pending"
  | "unknown_interrupt"
  | "interrupt_resolved"
  | "interrupt_expired"
  | "interrupt_invalid"
  | "thread_archived"
  | "thread_busy"
  | "provider_unavailable"
  | "not_found";

export type BeginRunResult =
  | { ok: true; run: Run; resumed: ResumedCall[]; remote: RemoteResumed[]; routine: RoutineContext | null }
  | { ok: false; reason: BeginRunRefusal };

/**
 * What a run carries from the routine task it belongs to: the model and thinking level the routine
 * chose and its webhook payload (untrusted data). A follow-up run that answers a routine run's
 * interrupts belongs to that same task, so it keeps all three.
 */
export interface RoutineContext {
  modelId: string | null;
  thinkingLevel: ThinkingLevel | null;
  untrustedPayload: RoutineHookPayload | null;
}

export interface BeginRunInput {
  userId: string;
  threadId: string;
  runId: string;
  initiator?: InitiatorKind;
  botMessage?: BotMessageOrigin;
  queuedRoutine?: boolean;
  taskReplyIds?: readonly string[];
  /** The answers the request carries; null when it carries none (a new message). */
  resume: readonly ResumeAnswer[] | null;
  /** The fingerprint of a stored call's arguments text; null when it has none (not JSON). */
  fingerprint(argumentsText: string): string | null;
  /** Durable admission: all dependent writes commit with the queued run and its answers. */
  verifyAdmission?: (tx: DbTransaction) => Promise<boolean>;
  admission?: (tx: DbTransaction, begun: Extract<BeginRunResult, { ok: true }>) => Promise<void>;
  chatAttachments?: { botId: string; files: Attachment[] };
}

/**
 * Expires, by the database clock, the thread's pending interrupts past expires_at: the interrupt
 * expires, the run that waited for it is cancelled (no frame: its terminal is written), its effect
 * expires. The caller holds the thread row lock.
 */
export async function expireThreadInterrupts(tx: DbTransaction, input: { userId: string; threadId: string }): Promise<void> {
  const due = await tx
    .select({ interrupt: runInterrupts, liveCli: sql<boolean>`${runs.status} = 'running' and ${bots.runtimeKind} = 'cli'` })
    .from(runInterrupts)
    .innerJoin(runs, and(eq(runs.threadId, runInterrupts.threadId), eq(runs.id, runInterrupts.runId)))
    .innerJoin(bots, and(eq(bots.id, runInterrupts.botId), botAccessCondition(input.userId)))
    .where(
      and(
        eq(runInterrupts.userId, input.userId),
        eq(runInterrupts.threadId, input.threadId),
        eq(runInterrupts.status, "pending"),
        lte(runInterrupts.expiresAt, sql`now()`),
      ),
    );
  for (const { interrupt, liveCli } of due) {
    if (liveCli && interrupt.effectId && (interrupt.kind === "hand_off" || interrupt.kind === "approval_required")) {
      await cancelCliApproval(tx, interrupt);
      continue;
    }
    const settled = await settleInterruptInTransaction(tx, { ...input, interruptId: interrupt.id, to: "expired" });
    if (!settled.ok) continue;
    if (liveCli && interrupt.kind === "question") continue;
    const cancelled = await transitionRun(tx, {
      threadId: input.threadId,
      runId: interrupt.runId,
      from: ["waiting_input"],
      to: "cancelled",
      finishedAt: new Date(),
    });
    if (cancelled.ok) await stageRunOutcome(tx, input.userId, cancelled.run);
    if (interrupt.effectId) {
      await transitionEffect(tx, { ...input, effectId: interrupt.effectId, to: "expired" });
    }
  }
}

/** The stored tool call an interrupt asks about: from its anchor message, in this thread. */
async function storedToolCall(
  tx: DbTransaction,
  interrupt: RunInterrupt,
): Promise<{ name: string; arguments: string } | null> {
  const [anchor] = await tx
    .select({ content: messages.content })
    .from(messages)
    .where(and(eq(messages.threadId, interrupt.threadId), eq(messages.id, interrupt.anchorMessageId)))
    .limit(1);
  const calls = (anchor?.content as { toolCalls?: unknown } | null | undefined)?.toolCalls;
  if (!Array.isArray(calls)) return null;
  for (const call of calls) {
    const fn = (call as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }).function;
    if ((call as { id?: unknown }).id !== interrupt.toolCallId) continue;
    if (typeof fn?.name !== "string" || typeof fn.arguments !== "string") return null;
    return { name: fn.name, arguments: fn.arguments };
  }
  return null;
}

/**
 * Opens a run for the request in a transaction holding the thread row lock. It first expires
 * overdue interrupts and commits those expirations even if it later refuses the request. Then,
 * without answers, refuses while an interrupt is pending; with answers, checks that they name
 * pending interrupts of this thread, all of them, and that each stored tool call still has the
 * fingerprint it was asked about. Only then does it insert the run (running), settle each
 * interrupt (approved/rejected: resolved; cancelled: cancelled), its effect (approved, or denied)
 * and the run that waited (completed, or cancelled when every answer to it is cancelled), and
 * append action.approved / action.rejected pointing at the "ask" row. An external agent's own
 * approval (remote_approval) has no effect and no "ask" row: it is checked the same way
 * (user, thread, pending, not expired, its tool call still in the thread), settled, answered in
 * the trail by action.approved / action.rejected pointing at the decision to dial the agent in the
 * run that asked, and returned in `remote` for the run to forward. Concurrent requests serialize on the lock: of two answers to
 * one interrupt, the second finds it resolved.
 */
export async function beginRun(db: Db | DbTransaction, input: BeginRunInput): Promise<BeginRunResult> {
  const scope = { userId: input.userId, threadId: input.threadId };
  return db.transaction(async (tx): Promise<BeginRunResult> => {
    if (!await lockActorAccess(tx, scope.userId)) return { ok: false, reason: "not_found" };
    // Depends only on the caller's own provider access, so it tells nothing about the thread.
    if (input.verifyAdmission && !await input.verifyAdmission(tx)) return { ok: false, reason: "provider_unavailable" };
    await lockThreadForWrite(tx, scope);
    const task = await getThreadTask(tx, scope);
    if (task?.archivedAt || task?.state === "saved") return { ok: false, reason: "thread_archived" };
    let newTaskReply = false;
    if (task && input.taskReplyIds?.length && (task.state === "done" || !input.admission)) {
      const prior = await tx.select({ id: messages.id }).from(messages)
        .where(and(eq(messages.threadId, task.executionThreadId), inArray(messages.id, [...new Set(input.taskReplyIds)])));
      const existing = new Set(prior.map(({ id }) => id));
      newTaskReply = input.taskReplyIds.some((id) => !existing.has(id));
    }
    if (task?.state === "done" && !newTaskReply) return { ok: false, reason: "thread_archived" };
    await expireThreadInterrupts(tx, scope);

    const pending = await tx
      .select()
      .from(runInterrupts)
      .where(
        and(
          eq(runInterrupts.userId, input.userId),
          eq(runInterrupts.threadId, input.threadId),
          eq(runInterrupts.status, "pending"),
        ),
      );
    const answers = input.resume ?? [];
    const named =
      answers.length === 0
        ? []
        : await tx
            .select()
            .from(runInterrupts)
            .where(
              and(
                eq(runInterrupts.userId, input.userId),
                eq(runInterrupts.threadId, input.threadId),
                inArray(
                  runInterrupts.id,
                  // An id that is not a uuid names nothing (and must not reach the uuid column).
                  answers.map((entry) => entry.interruptId).filter((id) => UUID.test(id)),
                ),
              ),
            );
    const byId = new Map(named.map((interrupt) => [interrupt.id, interrupt]));
    for (const entry of answers) {
      const interrupt = byId.get(entry.interruptId.toLowerCase());
      if (!interrupt) return { ok: false, reason: "unknown_interrupt" };
      if (interrupt.status === "expired") return { ok: false, reason: "interrupt_expired" };
      if (interrupt.status !== "pending") return { ok: false, reason: "interrupt_resolved" };
    }
    const answered = new Set(answers.map((entry) => entry.interruptId.toLowerCase()));
    if (pending.some((interrupt) => !answered.has(interrupt.id))) return { ok: false, reason: "interrupt_pending" };

    const calls: Array<Omit<ResumedCall, "approvedAuditId" | "approvedTarget"> & { decidedAuditId: string }> = [];
    const remote: RemoteResumed[] = [];
    for (const entry of answers) {
      const interrupt = byId.get(entry.interruptId.toLowerCase())!;
      if (interrupt.kind === "remote_approval") {
        // The agent's own approval: no effect, no policy; the call it asks about must still be in
        // the thread as the agent sent it.
        if (interrupt.remoteInterruptId === null || interrupt.toolCallId === null || !(await storedToolCall(tx, interrupt))) {
          return { ok: false, reason: "interrupt_invalid" };
        }
        remote.push({
          interruptId: interrupt.id,
          remoteInterruptId: interrupt.remoteInterruptId,
          answer: entry.answer,
          interruptedRunId: interrupt.runId,
          toolCallId: interrupt.toolCallId,
          parentToolCallId: interrupt.parentToolCallId,
          subagentRunId: interrupt.subagentRunId,
        });
        continue;
      }
      const [effect] = interrupt.effectId
        ? await tx
            .select()
            .from(externalEffects)
            .where(and(eq(externalEffects.id, interrupt.effectId), eq(externalEffects.userId, input.userId)))
            .limit(1)
        : [];
      const stored = await storedToolCall(tx, interrupt);
      // A call through the lazy catalog was decided and recorded as the tool it names.
      const call = stored && storedCallTarget(stored);
      if (!effect || effect.status !== "intended" || !call || call.name !== effect.tool) {
        return { ok: false, reason: "interrupt_invalid" };
      }
      if (input.fingerprint(call.arguments) !== effect.argsFingerprint) return { ok: false, reason: "interrupt_invalid" };
      calls.push({
        interruptId: interrupt.id,
        answer: entry.answer,
        interruptedRunId: interrupt.runId,
        toolCallId: effect.toolCallId,
        tool: effect.tool,
        intent: effect.intent,
        arguments: call.arguments,
        argsFingerprint: effect.argsFingerprint,
        effectId: effect.id,
        decidedAuditId: effect.decidedAuditId,
        handOff: interrupt.kind === "hand_off",
      });
    }

    const [running] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.threadId, input.threadId), input.admission
        ? or(inArray(runs.status, ["running", "leased"]), and(eq(runs.status, "queued"), answers.length > 0 ? inArray(runs.initiator, ["person", "bot"]) : undefined))
        : eq(runs.status, "running")))
      .limit(1);
    if (running) return { ok: false, reason: "thread_busy" };
    let run;
    if (input.queuedRoutine) {
      const [queued] = await tx.select().from(runs).where(and(eq(runs.threadId, input.threadId), eq(runs.id, input.runId), eq(runs.status, "queued"), eq(runs.initiator, "routine"))).for("update");
      if (!queued?.taskId) return { ok: false, reason: "thread_busy" };
      const leased = await transitionRun(tx, { threadId: input.threadId, runId: input.runId, from: ["queued"], to: "leased" });
      if (!leased.ok) return { ok: false, reason: "thread_busy" };
      const started = await transitionRun(tx, { threadId: input.threadId, runId: input.runId, from: ["leased"], to: "running" });
      if (!started.ok) return { ok: false, reason: "thread_busy" };
      await tx.update(routineTasks).set({ status: "running" }).where(and(eq(routineTasks.id, queued.taskId), eq(routineTasks.userId, input.userId), eq(routineTasks.threadId, input.threadId)));
      run = started.run;
    } else {
      // A person's decision keeps the prior run's task, mailbox or channel task origin.
      const answered = [...new Set([...calls, ...remote].map((call) => call.interruptedRunId))];
      const parents = answered.length === 0 ? [] : await tx.select({ taskId: runs.taskId, botMessage: runs.botMessage }).from(runs)
        .where(and(eq(runs.threadId, input.threadId), inArray(runs.id, answered)));
      const tasks = new Set(parents.flatMap((parent) => parent.taskId ? [parent.taskId] : []));
      const botMessage = input.botMessage ?? parents.find((parent) => parent.botMessage)?.botMessage;
      run = await createRun(tx, {
        id: input.runId, threadId: input.threadId, status: input.admission ? "queued" : "running",
        initiator: botMessage ? "bot" : input.initiator, botMessage: botMessage ?? undefined,
        ...(tasks.size === 1 ? { taskId: [...tasks][0]! } : {}),
      });
      await inheritChannelTaskRun(tx, { userId: input.userId, threadId: input.threadId, runId: run.id }, answered);
    }

    const resumed: ResumedCall[] = [];
    for (const { decidedAuditId, ...call } of calls) {
      const cancelled = call.answer === "cancelled";
      const settled = await settleInterruptInTransaction(tx, {
        ...scope,
        interruptId: call.interruptId,
        ...(cancelled
          ? { to: "cancelled", resolvedByRunId: run.id }
          : { to: "resolved", decision: call.answer as "approved" | "rejected", resolvedByRunId: run.id }),
      });
      const effect = await transitionEffect(tx, {
        ...scope,
        effectId: call.effectId,
        from: ["intended"],
        // A hand-off never runs here, whatever the answer.
        to: call.answer === "approved" && !call.handOff ? "approved" : "denied",
        argsFingerprint: call.argsFingerprint,
      });
      // Checked above under the same lock: a miss means the rows changed under it.
      if (!settled.ok || !effect.ok) throw new Error(`interrupt ${call.interruptId} changed while it was answered`);

      let approvedAuditId: string | null = null;
      let approvedTarget: AuditTarget | null = null;
      if (!cancelled) {
        const [ask] = await tx
          .select()
          .from(auditEvents)
          .where(and(eq(auditEvents.id, decidedAuditId), eq(auditEvents.userId, input.userId)))
          .limit(1);
        if (!ask) throw new Error(`the ask row of interrupt ${call.interruptId} is missing`);
        const { id } = await insertAuditEvent(tx, {
          userId: input.userId,
          botId: ask.botId,
          threadId: input.threadId,
          // The answer is about the call of the run that asked.
          runId: call.interruptedRunId,
          toolCallId: call.toolCallId,
          initiatorKind: "person",
          eventType: call.answer === "approved" ? "action.approved" : "action.rejected",
          action: ask.action,
          intent: ask.intent,
          target: ask.target,
          decision: call.answer === "approved" ? "allow" : "deny",
          decisionSource: "approval",
          ruleId: ask.ruleId,
          ruleLabel: ask.ruleLabel,
          reason: call.handOff ? (call.answer === "approved" ? "The person did it themselves." : "The person chose not to do it.") : null,
          carriedOut: false,
          decidedEventId: ask.id,
          errorName: null,
        });
        if (call.answer === "approved" && !call.handOff) {
          approvedAuditId = id;
          approvedTarget = ask.target;
        }
      }
      resumed.push({ ...call, approvedAuditId, approvedTarget });
    }
    for (const answer of remote) {
      const settled = await settleInterruptInTransaction(tx, {
        ...scope,
        interruptId: answer.interruptId,
        ...(answer.answer === "cancelled"
          ? { to: "cancelled", resolvedByRunId: run.id }
          : { to: "resolved", decision: answer.answer, resolvedByRunId: run.id }),
      });
      if (!settled.ok) throw new Error(`interrupt ${answer.interruptId} changed while it was answered`);
      if (answer.answer === "cancelled") continue;
      // OwnBot's only decision in the run that asked is its dial: the answer points at it.
      const [dialled] = await tx
        .select()
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.userId, input.userId),
            eq(auditEvents.threadId, input.threadId),
            eq(auditEvents.runId, answer.interruptedRunId),
            eq(auditEvents.eventType, "action.decided"),
            eq(auditEvents.action, REMOTE_AGENT_TOOL),
            eq(auditEvents.decision, "allow"),
          ),
        )
        .limit(1);
      if (!dialled) throw new Error(`the dial row of interrupt ${answer.interruptId} is missing`);
      await insertAuditEvent(tx, {
        userId: input.userId,
        botId: dialled.botId,
        threadId: input.threadId,
        runId: answer.interruptedRunId,
        toolCallId: answer.toolCallId,
        initiatorKind: "person",
        eventType: answer.answer === "approved" ? "action.approved" : "action.rejected",
        action: dialled.action,
        intent: dialled.intent,
        target: dialled.target,
        decision: answer.answer === "approved" ? "allow" : "deny",
        decisionSource: "approval",
        ruleId: dialled.ruleId,
        ruleLabel: dialled.ruleLabel,
        carriedOut: false,
        decidedEventId: dialled.id,
        errorName: null,
      });
    }

    const settledCalls = [...resumed, ...remote];
    for (const runId of new Set(settledCalls.map((call) => call.interruptedRunId))) {
      const all = settledCalls.filter((call) => call.interruptedRunId === runId);
      const settled = await transitionRun(tx, {
        threadId: input.threadId,
        runId,
        from: ["waiting_input"],
        to: all.every((call) => call.answer === "cancelled") ? "cancelled" : "completed",
        finishedAt: new Date(),
      });
      if (!settled.ok) throw new Error(`run ${runId} no longer waits for its answers`);
      await publishSettledDeliveryChanges(tx, { ...scope, runId });
    }
    const [routine] = run.taskId
      ? await tx.select({ modelId: routineTasks.modelId, thinkingLevel: routineTasks.thinkingLevel, untrustedPayload: routineTasks.untrustedPayload }).from(routineTasks).where(and(eq(routineTasks.id, run.taskId), eq(routineTasks.userId, input.userId), eq(routineTasks.threadId, input.threadId)))
      : [];
    const begun = { ok: true as const, run, resumed, remote, routine: routine ?? null };
    if (input.chatAttachments) await keepChatAttachments(tx, input.userId, input.chatAttachments.botId, input.chatAttachments.files);
    if (input.admission) await input.admission(tx, begun);
    else if (newTaskReply) await reopenTaskForReply(tx, scope);
    await publishThreadBotChange(tx, scope);
    return begun;
  });
}
