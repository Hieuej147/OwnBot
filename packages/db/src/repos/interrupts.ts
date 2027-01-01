import { botAccessCondition, publishThreadBotChange } from "./host-access.ts";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { ConfirmBlock, InterruptDecision, InterruptKind, InterruptOriginKind, InterruptQuestionAnswer, InterruptQuestions, ProtectedSecretPrompt, SkillApprovalPreview } from "@ownbot/contracts";
import { publishChanges, type Db, type DbTransaction } from "../client.ts";
import { type RunInterrupt, auditEvents, bots, externalEffects, runInterrupts, runs, threads, messages } from "../schema.ts";
import { stageMobilePush } from "./mobile-push.ts";
import { recordThreadReply } from "./thread-read-state.ts";
import { lockThreadForWrite } from "./threads.ts";
import { recordTaskNeedsInput } from "./task-reports.ts";
import { getThreadTask, publishTasksChange } from "./task-activity.ts";

/** The pending OwnBot approval's tool call, resolved from the server's stored assistant message. */
export async function pendingToolCallForRule(db: Db, input: { userId: string; botId: string; interruptId: string }) {
  const [row] = await db.select({ interrupt: runInterrupts, content: messages.content, target: auditEvents.target })
    .from(runInterrupts)
    .innerJoin(messages, and(eq(messages.threadId, runInterrupts.threadId), eq(messages.id, runInterrupts.anchorMessageId)))
    .leftJoin(externalEffects, and(eq(externalEffects.id, runInterrupts.effectId), eq(externalEffects.userId, input.userId)))
    .leftJoin(auditEvents, and(eq(auditEvents.id, externalEffects.decidedAuditId), eq(auditEvents.userId, input.userId)))
    .where(and(eq(runInterrupts.id, input.interruptId), eq(runInterrupts.userId, input.userId), eq(runInterrupts.botId, input.botId), eq(runInterrupts.kind, "approval_required"), eq(runInterrupts.status, "pending"), gt(runInterrupts.expiresAt, sql`now()`)))
    .limit(1);
  const calls = (row?.content as { toolCalls?: unknown } | null | undefined)?.toolCalls;
  if (!Array.isArray(calls)) return null;
  const call = calls.find((entry) => entry && typeof entry === "object" && entry.id === row?.interrupt.toolCallId) as { function?: { name?: unknown; arguments?: unknown } } | undefined;
  return typeof call?.function?.name === "string" && typeof call.function.arguments === "string"
    ? { name: call.function.name, arguments: call.function.arguments, target: row?.target } : null;
}
import { IsolationError, requireMembership } from "../scope.ts";

export interface InsertInterruptInput {
  /** The AG-UI Interrupt.id, when the caller already sent it; default: a new uuid. */
  id?: string;
  userId: string;
  botId: string;
  threadId: string;
  runId: string;
  kind: InterruptKind;
  /** Default "ownbot". */
  origin?: InterruptOriginKind;
  /** origin remote: the agent's own interrupt id. */
  remoteInterruptId?: string | null;
  subagentRunId?: string | null;
  parentSubagentRunId?: string | null;
  parentToolCallId?: string | null;
  reason: string;
  toolCallId: string | null;
  originalToolName?: string;
  /** kind hand_off: why the person does it themselves. */
  handOffReason?: string;
  skillPreview?: SkillApprovalPreview;
  question?: InterruptQuestions;
  confirmBlock?: ConfirmBlock;
  secretPrompt?: ProtectedSecretPrompt;
  anchorMessageId: string;
  /** The effect waiting for this answer: same user, thread, run and tool call. */
  effectId: string | null;
  expiresAt: Date;
}

/**
 * Records a pending interrupt of a run in a thread the user owns with this bot, and, when it
 * names an effect, only an effect of the same run and tool call (IsolationError otherwise).
 */
export function insertInterrupt(db: Db, input: InsertInterruptInput): Promise<RunInterrupt> {
  return db.transaction((tx) => insertInterruptInTransaction(tx, input));
}

/** A secret request opened or settled: the requesting user's Vault request list changed. */
async function publishVaultRequestChange(tx: DbTransaction, interrupt: Pick<RunInterrupt, "userId" | "secretPrompt">) {
  if (interrupt.secretPrompt) await publishChanges(tx, [{ userIds: [interrupt.userId], change: { topic: "vault-requests" } }]);
}

export async function insertInterruptInTransaction(tx: DbTransaction, input: InsertInterruptInput): Promise<RunInterrupt> {
  await requireMembership(tx, input);
  await lockThreadForWrite(tx, input);
  if (input.effectId !== null) {
    const [effect] =
      input.toolCallId === null
        ? []
        : await tx
            .select({ id: externalEffects.id })
            .from(externalEffects)
            .where(
              and(
                eq(externalEffects.id, input.effectId),
                eq(externalEffects.userId, input.userId),
                eq(externalEffects.threadId, input.threadId),
                eq(externalEffects.runId, input.runId),
                eq(externalEffects.toolCallId, input.toolCallId),
              ),
            )
            .limit(1);
    if (!effect) throw new IsolationError(`effect ${input.effectId} is not an effect of run ${input.runId}`);
  }
  const [row] = await tx
    .insert(runInterrupts)
    .values({ ...input, origin: input.origin ?? "ownbot", status: "pending" })
    .returning();
  await recordThreadReply(tx, input, { kind: "interrupt", id: row!.id });
  await recordTaskNeedsInput(tx, input);
  await publishThreadBotChange(tx, row!);
  await publishVaultRequestChange(tx, row!);
  await stageMobilePush(tx, { userId: input.userId, threadId: input.threadId, subjectId: row!.id, kind: "waiting" });
  return row!;
}

/**
 * The user's open approvals across threads (the inbox, and the expiry check): pending, not past
 * expires_at, in a thread of theirs that is not archived; newest first.
 */
export async function listPendingInterrupts(db: Db, input: { userId: string }): Promise<RunInterrupt[]> {
  const rows = await db
    .select({ interrupt: runInterrupts })
    .from(runInterrupts)
    .innerJoin(threads, eq(threads.id, runInterrupts.threadId))
    .innerJoin(bots, eq(bots.id, threads.botId))
    .where(
      and(
        eq(runInterrupts.userId, input.userId),
        eq(threads.userId, input.userId),
        botAccessCondition(input.userId),
        isNull(threads.archivedAt),
        eq(runInterrupts.status, "pending"),
        gt(runInterrupts.expiresAt, sql`now()`),
      ),
    )
    .orderBy(desc(runInterrupts.createdAt), desc(runInterrupts.id));
  return rows.map((row) => row.interrupt);
}

export async function pendingRunSecretRequest(tx: DbTransaction, scope: { userId: string; threadId: string; runId: string }) {
  const [row] = await tx.select({ id: runInterrupts.id }).from(runInterrupts).where(and(
    eq(runInterrupts.userId, scope.userId), eq(runInterrupts.threadId, scope.threadId), eq(runInterrupts.runId, scope.runId),
    eq(runInterrupts.status, "pending"), isNotNull(runInterrupts.secretPrompt), gt(runInterrupts.expiresAt, sql`clock_timestamp()`),
  )).limit(1);
  return row;
}

/**
 * A thread's interrupts in creation order, scoped to the user. `open`: only those still waiting
 * for an answer (pending, not past expires_at), without expiring any — a read writes nothing.
 */
export async function listThreadInterrupts(
  db: Db | DbTransaction,
  input: { userId: string; threadId: string; open?: boolean },
): Promise<RunInterrupt[]> {
  return db
    .select()
    .from(runInterrupts)
    .where(
      and(
        eq(runInterrupts.userId, input.userId),
        eq(runInterrupts.threadId, input.threadId),
        input.open ? eq(runInterrupts.status, "pending") : undefined,
        input.open ? gt(runInterrupts.expiresAt, sql`now()`) : undefined,
      ),
    )
    .orderBy(asc(runInterrupts.createdAt), asc(runInterrupts.id));
}

/** Classify the interrupts shown in history against one database timestamp. */
export async function listThreadHistoryInterrupts(
  db: Db | DbTransaction,
  input: { userId: string; threadId: string },
) {
  const rows = await db
    .select({ interrupt: runInterrupts, open: sql<boolean>`${runInterrupts.status} = 'pending' and ${runInterrupts.expiresAt} > now()` })
    .from(runInterrupts)
    .where(
      and(
        eq(runInterrupts.userId, input.userId),
        eq(runInterrupts.threadId, input.threadId),
        inArray(runInterrupts.status, ["pending", "expired"]),
      ),
    )
    .orderBy(asc(runInterrupts.createdAt), asc(runInterrupts.id));
  const open: RunInterrupt[] = [];
  const expired: RunInterrupt[] = [];
  for (const row of rows) (row.open ? open : expired).push(row.interrupt);
  return { open, expired };
}

/**
 * How a pending interrupt ends: resolved by the run that answered it (only before expires_at),
 * cancelled (dropped; at any time), or expired (only once expires_at has passed).
 */
export type InterruptOutcome =
  | ({ to: "resolved"; resolvedByRunId: string } & ({ decision: InterruptDecision } | { answer: InterruptQuestionAnswer }))
  | { to: "cancelled"; resolvedByRunId: string | null }
  | { to: "expired" };

export type SettleInterruptResult =
  | { ok: true; interrupt: RunInterrupt }
  /** current: the interrupt as found, null when there is none with this id in this thread of this user. */
  | { ok: false; current: RunInterrupt | null };

type SettleInterruptInput = { userId: string; threadId: string; interruptId: string } & InterruptOutcome;

/**
 * Compare-and-set pending -> resolved|cancelled|expired, scoped to the user's thread: an id of
 * another thread or user is not found, so the answer never tells whether it exists. Concurrent
 * answers serialize on the row: exactly one wins, the others get the interrupt as it now is.
 * Expiry is decided by the database clock.
 */
export function settleInterrupt(db: Db, input: SettleInterruptInput): Promise<SettleInterruptResult> {
  return db.transaction((tx) => settleInterruptInTransaction(tx, input));
}

export async function settleInterruptInTransaction(
  tx: DbTransaction,
  input: SettleInterruptInput,
): Promise<SettleInterruptResult> {
  const scope = and(
    eq(runInterrupts.id, input.interruptId),
    eq(runInterrupts.threadId, input.threadId),
    eq(runInterrupts.userId, input.userId),
  );
  const answeringQuestion = input.to === "resolved" && "answer" in input;
  const expiry =
    input.to === "resolved"
      ? gt(runInterrupts.expiresAt, answeringQuestion ? sql`clock_timestamp()` : sql`now()`)
      : input.to === "expired"
        ? lte(runInterrupts.expiresAt, sql`now()`)
        : undefined;
  const [interrupt] = await tx
    .update(runInterrupts)
    .set({
      status: input.to,
      resolvedAt: sql`now()`,
      ...(input.to === "resolved" ? ("answer" in input ? { answer: input.answer } : { decision: input.decision }) : {}),
      ...(input.to !== "expired" ? { resolvedByRunId: input.resolvedByRunId } : {}),
    })
    .where(and(scope, eq(runInterrupts.status, "pending"), expiry,
      answeringQuestion ? eq(runInterrupts.kind, "question") : undefined))
    .returning();
  if (interrupt) {
    if (await getThreadTask(tx, input)) await publishTasksChange(tx, input.userId);
    await publishThreadBotChange(tx, interrupt);
    await publishVaultRequestChange(tx, interrupt);
    return { ok: true, interrupt };
  }
  const [current] = await tx.select().from(runInterrupts).where(scope).limit(1);
  return { ok: false, current: current ?? null };
}

export async function findInterruptKind(db: Db, input: { userId: string; botId: string; threadId: string; interruptId: string }) {
  const [row] = await db.select({ kind: runInterrupts.kind }).from(runInterrupts).where(and(
    eq(runInterrupts.id, input.interruptId), eq(runInterrupts.userId, input.userId),
    eq(runInterrupts.botId, input.botId), eq(runInterrupts.threadId, input.threadId),
  )).limit(1);
  return row?.kind;
}

/** A pending approval, hand-off or question of the user, for "Waiting for you". */
export interface ApprovalInboxRow {
  interrupt: RunInterrupt;
  tool: string | null;
  /** Pending interrupts of the same thread, this one included: they are answered together. */
  threadPending: number;
  live: boolean;
  content: unknown;
  target: typeof auditEvents.$inferSelect.target | null;
}

/**
 * The user's open tool approvals and hand-offs across threads, newest first: pending, not past
 * expires_at, in a thread of theirs that is not archived. The tool is the effect's (what was asked).
 */
export async function listApprovalInbox(db: Db, input: { userId: string }): Promise<ApprovalInboxRow[]> {
  const rows = await db
    .select({
      interrupt: runInterrupts,
      tool: externalEffects.tool,
      threadPending: sql<number>`(select count(*)::int from ${runInterrupts} other where other.thread_id = ${runInterrupts.threadId} and other.user_id = ${input.userId} and other.status = 'pending' and other.expires_at > now())`,
      live: sql<boolean>`${runs.status} = 'running'`,
      content: messages.content,
      target: auditEvents.target,
    })
    .from(runInterrupts)
    .innerJoin(threads, eq(threads.id, runInterrupts.threadId))
    .innerJoin(bots, and(eq(bots.id, runInterrupts.botId), botAccessCondition(input.userId)))
    .innerJoin(runs, and(eq(runs.threadId, threads.id), eq(runs.id, runInterrupts.runId)))
    .leftJoin(messages, and(eq(messages.threadId, runInterrupts.threadId), eq(messages.id, runInterrupts.anchorMessageId)))
    .leftJoin(externalEffects, and(eq(externalEffects.id, runInterrupts.effectId), eq(externalEffects.userId, input.userId)))
    .leftJoin(auditEvents, and(eq(auditEvents.id, externalEffects.decidedAuditId), eq(auditEvents.userId, input.userId)))
    .where(
      and(
        eq(runInterrupts.userId, input.userId),
        eq(threads.userId, input.userId),
        isNull(threads.archivedAt),
        or(
          and(inArray(runInterrupts.kind, ["approval_required", "hand_off"]), isNotNull(externalEffects.id)),
          and(eq(runInterrupts.kind, "question"), or(isNotNull(runInterrupts.question), isNotNull(runInterrupts.confirmBlock)),
            eq(runs.status, "running"), isNull(runs.stopRequestedAt)),
        ),
        or(inArray(runs.status, ["waiting_input", "waiting_takeover"]), and(eq(runs.status, "running"), isNull(runs.stopRequestedAt))),
        eq(runInterrupts.status, "pending"),
        gt(runInterrupts.expiresAt, sql`now()`),
      ),
    )
    .orderBy(desc(runInterrupts.createdAt), desc(runInterrupts.id));
  return rows;
}
