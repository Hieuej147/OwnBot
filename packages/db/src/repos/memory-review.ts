import { actorAccessCondition, lockActorAccess } from "./actor-access.ts";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { MESSAGE_LINKED_EVENT, backgroundJobKey, type BackgroundJob, type LearnedSkillDraft, type JobReceipt, type SkillLearningMode } from "@ownbot/contracts";
import { inReadOnlyTransaction, type Db, type DbTransaction } from "../client.ts";
import { auditEvents, bots, events, memoryReviewContexts, messageConversationText, messages, messagingConversations, messagingRunOrigins, notSetupMessage, runs, threads, type Run } from "../schema.ts";
import { commitReviewedMemories, listReviewMemories, type BotMemoryRequest } from "./bot-memories.ts";
import { cancelBackgroundJob, isCurrentBackgroundJob, retireBackgroundJob, stageBackgroundJob } from "./job-outbox.ts";
import { channelThreadGuard } from "./threads.ts";
import { botAccessCondition } from "./host-access.ts";
import { getSkillLearningMode, listSkillLearningHints, stageSkillQuestion, type SkillReviewTarget } from "./skill-learning.ts";

type Scope = Extract<BackgroundJob, { name: "memory.review" }>["payload"];
type Context = typeof memoryReviewContexts.$inferSelect;
const IDLE_MS = 15 * 60_000;
const IDLE_TURNS = 3;
const BUSY_RECHECK_MS = 30_000;
const MESSAGE_LIMIT = 120;

function job(scope: Scope): BackgroundJob {
  const { userId, botId, threadId } = scope;
  return { name: "memory.review", payload: { userId, botId, threadId } };
}

const ownedThread = ({ userId, threadId }: Omit<Scope, "botId">) => and(eq(threads.id, threadId), eq(threads.userId, userId));

function reviewThread(tx: Db | DbTransaction, scope: Omit<Scope, "botId">, includeRemote = false) {
  return tx.select({ thread: threads, bot: bots }).from(threads)
    .innerJoin(bots, eq(bots.id, threads.botId))
    .where(and(ownedThread(scope), botAccessCondition(scope.userId), isNull(threads.archivedAt), isNull(bots.archivedAt),
      includeRemote ? undefined : eq(bots.runtimeKind, "cli"),
      channelThreadGuard(),
      sql`not exists (select 1 from ${messagingConversations} where ${messagingConversations.userId} = ${threads.userId}
        and ${messagingConversations.threadId} = ${threads.id})`));
}

export async function memoryReviewEnabledForTurn(db: Db, scope: Omit<Scope, "botId"> & { runId: string }): Promise<boolean | undefined> {
  const [row] = await reviewThread(db, scope)
    .innerJoin(runs, and(eq(runs.threadId, threads.id), eq(runs.id, scope.runId), privateTurn(scope.userId)));
  return row?.bot.userId === scope.userId ? row.bot.memoryReviewInterval !== 0 : undefined;
}

function privateTurn(userId: string) {
  return and(eq(runs.initiator, "person"), isNull(runs.taskId), isNull(runs.botMessage),
    sql`(${runs.executionIntent}->>'continuesRoutine') is distinct from 'true'`,
    sql`jsonb_path_exists(${runs.executionIntent}, '$.userMessages[*] ? (@.setup == true)') is distinct from true`,
    sql`not exists (select 1 from ${messagingRunOrigins} where ${messagingRunOrigins.userId} = ${userId}
      and ${messagingRunOrigins.threadId} = ${runs.threadId} and ${messagingRunOrigins.runId} = ${runs.id})`);
}

async function nextContext(tx: DbTransaction, scope: Scope) {
  const [context] = await tx.select().from(memoryReviewContexts)
    .where(and(eq(memoryReviewContexts.threadId, scope.threadId), gt(memoryReviewContexts.turns, 0)))
    .orderBy(asc(memoryReviewContexts.contextSeq)).limit(1);
  return context;
}

function dueAt(context: Context | undefined, resetSeq: number, interval: number): Date | undefined {
  if (!context || interval === 0) return undefined;
  if (context.contextSeq < resetSeq || context.turns >= interval) return context.lastTurnAt;
  if (context.turns >= IDLE_TURNS) return new Date(context.lastTurnAt.getTime() + IDLE_MS);
  return undefined;
}

async function schedule(tx: DbTransaction, scope: Scope, resetSeq: number, interval: number) {
  const availableAt = dueAt(await nextContext(tx, scope), resetSeq, interval);
  if (availableAt) await stageBackgroundJob(tx, { job: job(scope), availableAt });
  else await cancelBackgroundJob(tx, job(scope));
}

/** Called only when finishRun wins, while it holds the thread lock. */
export async function recordMemoryReviewTurn(tx: DbTransaction, input: Omit<Scope, "botId"> & {
  run: Run; terminalSeq: number; finishedAt: Date; changedMemory: boolean; remoteMemoryReview?: boolean;
}): Promise<void> {
  if (input.run.initiator !== "person" || input.run.taskId || input.run.botMessage
    || input.run.executionIntent?.continuesRoutine || input.run.executionIntent?.userMessages.some(({ setup }) => setup)) return;
  const [row] = await reviewThread(tx, input, input.remoteMemoryReview)
    .innerJoin(runs, and(eq(runs.threadId, threads.id), eq(runs.id, input.run.id), privateTurn(input.userId)));
  if (!row) return;

  const { resetSeq } = row.thread;
  const scope = { userId: input.userId, threadId: input.threadId, botId: row.bot.id };
  if (row.bot.userId !== scope.userId && await getSkillLearningMode(tx) === "off") {
    await tx.delete(memoryReviewContexts).where(eq(memoryReviewContexts.threadId, scope.threadId));
    await cancelBackgroundJob(tx, job(scope));
    return;
  }
  const lastTurn = { lastTurnSeq: input.terminalSeq, lastTurnAt: input.finishedAt, lastRunId: input.run.id };
  await tx.insert(memoryReviewContexts).values({
    threadId: scope.threadId, contextSeq: resetSeq, throughSeq: input.changedMemory ? input.terminalSeq : resetSeq,
    turns: input.changedMemory ? 0 : 1, ...lastTurn,
  }).onConflictDoUpdate({
    target: [memoryReviewContexts.threadId, memoryReviewContexts.contextSeq],
    set: { ...lastTurn, ...(input.changedMemory
      ? { turns: 0, throughSeq: input.terminalSeq }
      : { turns: sql`${memoryReviewContexts.turns} + 1` }) },
  });
  await schedule(tx, scope, resetSeq, row.bot.memoryReviewInterval);
}

/** Keep the old checkpoint until its review runs. The new reset marker starts a fresh count. */
export async function scheduleRetiringMemoryReview(tx: DbTransaction, input: Omit<Scope, "botId"> & { previousResetSeq: number; resetSeq: number }): Promise<void> {
  const [row] = await reviewThread(tx, input);
  if (!row) return;
  if (row.bot.memoryReviewInterval !== 0) {
    // Threads with history from before reviews were enabled may have no checkpoint yet.
    const where = and(eq(memoryReviewContexts.threadId, input.threadId), eq(memoryReviewContexts.contextSeq, input.previousResetSeq));
    const [existing] = await tx.select({ threadId: memoryReviewContexts.threadId }).from(memoryReviewContexts).where(where);
    if (!existing) {
      const [last] = await tx.select({ seq: events.seq, id: runs.id, at: events.createdAt }).from(events)
        .innerJoin(threads, and(eq(threads.id, events.threadId), ownedThread(input)))
        .innerJoin(runs, and(eq(runs.threadId, events.threadId), eq(runs.id, events.runId)))
        .where(and(eq(events.type, "RUN_FINISHED"), eq(runs.status, "completed"), gt(events.seq, input.previousResetSeq), privateTurn(input.userId)))
        .orderBy(desc(events.seq)).limit(1);
      if (last) await tx.insert(memoryReviewContexts).values({
        threadId: input.threadId, contextSeq: input.previousResetSeq, throughSeq: input.previousResetSeq,
        lastTurnSeq: last.seq, lastRunId: last.id, lastTurnAt: last.at, turns: 1,
      });
    }
  }
  await tx.delete(memoryReviewContexts).where(and(eq(memoryReviewContexts.threadId, input.threadId),
    row.bot.memoryReviewInterval === 0 ? undefined : eq(memoryReviewContexts.turns, 0)));
  await schedule(tx, { ...input, botId: row.bot.id }, input.resetSeq, row.bot.memoryReviewInterval);
}

async function conversation(tx: DbTransaction, scope: Scope, context: Context) {
  const finished = alias(events, "review_finished");
  const text = sql<string>`${messageConversationText(messages.content)}`;
  const rows = await tx.select({ role: messages.role, text, runId: runs.id }).from(finished)
    .innerJoin(threads, and(eq(threads.id, finished.threadId), ownedThread(scope)))
    .innerJoin(runs, and(eq(runs.threadId, finished.threadId), eq(runs.id, finished.runId)))
    .innerJoin(events, and(eq(events.threadId, finished.threadId), eq(events.runId, finished.runId), eq(events.type, MESSAGE_LINKED_EVENT)))
    .innerJoin(messages, and(eq(messages.threadId, events.threadId), sql`${messages.id} = ${events.payload}->>'messageId'`))
    .where(and(eq(finished.type, "RUN_FINISHED"), eq(runs.status, "completed"), privateTurn(scope.userId),
      gt(finished.seq, context.throughSeq), lte(finished.seq, context.lastTurnSeq),
      eq(messages.contextSeq, context.contextSeq), inArray(messages.role, ["user", "assistant"]), notSetupMessage(messages.content),
      sql`btrim(${text}) <> '' and ${messages.content}->'subagent' is null and ${messages.content}->'botMessage' is null`))
    .orderBy(desc(events.seq)).limit(MESSAGE_LIMIT);
  return rows.reverse();
}

async function reviewSkillSteps(tx: DbTransaction, scope: Scope, turnIds: string[]) {
  if (!turnIds.length) return [];
  const rows = await tx.select({ tool: auditEvents.action, decision: auditEvents.decision, event: auditEvents.eventType })
    .from(auditEvents).where(and(eq(auditEvents.threadId, scope.threadId), eq(auditEvents.userId, scope.userId),
      eq(auditEvents.botId, scope.botId), inArray(auditEvents.runId, turnIds), isNotNull(auditEvents.toolCallId),
      inArray(auditEvents.eventType, ["action.decided", "action.failed"])))
    .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id)).limit(80);
  return rows.reverse();
}

export interface MemoryReviewInput {
  context: Context;
  bot: Pick<typeof bots.$inferSelect, "name" | "description" | "instructions" | "provider" | "modelId" | "thinkingLevel" | "memoryClearVersion"
    | "runtimeKind" | "runtimeEndpointUrl" | "remoteSurfaceEpoch">;
  memories: Awaited<ReturnType<typeof listReviewMemories>>;
  messages: (Omit<Awaited<ReturnType<typeof conversation>>[number], "runId"> & { runId?: string })[];
  skillLearning?: Awaited<ReturnType<typeof listSkillLearningHints>> & {
    mode: Exclude<SkillLearningMode, "off">;
    steps: Awaited<ReturnType<typeof reviewSkillSteps>>;
  };
}

/** The provider call runs on a consistent snapshot without holding any business locks. */
export function loadMemoryReview(db: Db, scope: Scope, receipt: JobReceipt): Promise<MemoryReviewInput | { retryAt: Date } | undefined> {
  if (receipt.userId !== scope.userId || receipt.key !== backgroundJobKey(job(scope))) return Promise.resolve(undefined);
  return inReadOnlyTransaction(db, async (tx) => {
    if (!await isCurrentBackgroundJob(tx, receipt)) return undefined;
    const [row] = await reviewThread(tx, scope, true);
    if (!row || row.bot.id !== scope.botId) return undefined;
    const context = await nextContext(tx, scope);
    const due = dueAt(context, row.thread.resetSeq, row.bot.memoryReviewInterval);
    if (!context || !due) return undefined;
    if (due.getTime() > Date.now()) return { retryAt: due };
    if (context.contextSeq === row.thread.resetSeq) {
      const [active] = await tx.select({ id: runs.id }).from(runs)
        .where(and(eq(runs.threadId, row.thread.id), inArray(runs.status, ["queued", "leased", "running"]))).limit(1);
      if (active) return { retryAt: new Date(Date.now() + BUSY_RECHECK_MS) };
    }
    const mode = await getSkillLearningMode(tx);
    const ownsBot = row.bot.userId === scope.userId;
    if (!ownsBot && mode === "off") return undefined;
    const messages = await conversation(tx, scope, context);
    const turnIds = [...new Set(messages.map(({ runId }) => runId))].slice(-40);
    const skillLearning = mode === "off" ? undefined : {
      mode,
      ...await listSkillLearningHints(tx, { ...scope, botOwnerId: row.bot.userId }),
      steps: await reviewSkillSteps(tx, scope, turnIds),
    };
    const { name, description, instructions, provider, modelId, thinkingLevel, memoryClearVersion, runtimeKind, runtimeEndpointUrl, remoteSurfaceEpoch } = row.bot;
    const bot = { name, description, instructions: ownsBot ? instructions : "", provider, modelId, thinkingLevel, memoryClearVersion,
      runtimeKind, runtimeEndpointUrl, remoteSurfaceEpoch };
    return { context, bot, memories: ownsBot ? await listReviewMemories(tx, scope) : [],
      messages, ...(skillLearning ? { skillLearning } : {}) };
  });
}

export async function verifyMemoryReview(db: Db, scope: Scope, read: MemoryReviewInput): Promise<void> {
  const [row] = await reviewThread(db, scope, true).innerJoin(memoryReviewContexts, and(
    eq(memoryReviewContexts.threadId, threads.id), eq(memoryReviewContexts.contextSeq, read.context.contextSeq),
    eq(memoryReviewContexts.throughSeq, read.context.throughSeq), actorAccessCondition(scope.userId),
  ));
  if (!row || row.bot.id !== scope.botId || row.bot.provider !== read.bot.provider || !row.bot.memoryReviewInterval
    || row.bot.runtimeKind !== read.bot.runtimeKind || row.bot.remoteSurfaceEpoch !== read.bot.remoteSurfaceEpoch
    || row.bot.memoryClearVersion !== read.bot.memoryClearVersion || (row.bot.userId !== scope.userId && await getSkillLearningMode(db) === "off")) {
    throw new Error("Memory review is no longer current.");
  }
}

export function finishMemoryReview(db: Db, scope: Scope, receipt: JobReceipt, read: MemoryReviewInput, draft?: {
  versions: ReadonlyMap<string, string>; requests: readonly BotMemoryRequest[]; semanticMemoryEnabled?: boolean;
  skill?: { draft: LearnedSkillDraft; target?: SkillReviewTarget };
}): Promise<Awaited<ReturnType<typeof stageSkillQuestion>>> {
  return db.transaction(async (tx) => {
    const [locked] = await tx.select({ id: threads.id }).from(threads).where(ownedThread(scope)).for("update");
    if (!locked || !await lockActorAccess(tx, scope.userId)) { await retireBackgroundJob(tx, receipt); return; }
    const [row] = await reviewThread(tx, scope, true);
    if (!row || row.bot.id !== scope.botId || row.bot.runtimeKind !== read.bot.runtimeKind || row.bot.remoteSurfaceEpoch !== read.bot.remoteSurfaceEpoch) {
      await retireBackgroundJob(tx, receipt);
      return;
    }
    const { context } = read;
    const where = and(eq(memoryReviewContexts.threadId, scope.threadId), eq(memoryReviewContexts.contextSeq, context.contextSeq),
      eq(memoryReviewContexts.throughSeq, context.throughSeq));
    const [current] = await tx.select().from(memoryReviewContexts).where(where);
    if (!current) { await retireBackgroundJob(tx, receipt); return; }
    // New turns may replace the outbox receipt while the model is working. The checkpoint is the
    // save fence: keep those turns pending and consume only the snapshot, even on provider failure.
    const skill = draft?.skill && row.bot.memoryReviewInterval && row.bot.memoryClearVersion === read.bot.memoryClearVersion
      ? await stageSkillQuestion(tx, scope, draft.skill.draft, draft.skill.target) : undefined;
    if (draft?.requests.length && row.bot.userId === scope.userId) {
      const { semanticMemoryEnabled, requests, versions } = draft;
      await commitReviewedMemories(tx, { ...scope, runId: context.lastRunId, semanticMemoryEnabled }, { requests, versions, clearVersion: read.bot.memoryClearVersion });
    }
    if (context.contextSeq < row.thread.resetSeq && current.lastTurnSeq === context.lastTurnSeq) {
      await tx.delete(memoryReviewContexts).where(where);
    } else {
      await tx.update(memoryReviewContexts).set({ throughSeq: context.lastTurnSeq, turns: current.turns - context.turns }).where(where);
    }
    await retireBackgroundJob(tx, receipt);
    await schedule(tx, scope, row.thread.resetSeq, row.bot.memoryReviewInterval);
    return skill;
  });
}
