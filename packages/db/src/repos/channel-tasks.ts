import { listReplyAttachments } from "./artifacts.ts";
import { lockActorAccess } from "./actor-access.ts";
import { and, asc, desc, eq, exists, gt, inArray, isNotNull, isNull, lt, max, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  backgroundJobKey, CHANNEL_MESSAGE_MAX_CHARACTERS, CHANNEL_PARALLEL_LIMIT, CHANNEL_TASK_CONTEXT_CHARACTERS, CHANNEL_TASK_CONTEXT_MESSAGES, CHANNEL_TASK_OPEN_STATUSES,
  type ChannelTaskStatus, type JobReceipt,
} from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { bots, channelBotThreads, channelMembers, channelMessages, channels, channelSends, channelTasks, runInterrupts, runs, threads, type Bot, type Run, type Thread } from "../schema.ts";
import { hasResourceReservations, lockChannelScheduling, resourcesConflict, wakeResourceWaiters } from "./channel-resources.ts";
import { assignFingerprint, createChannelTasks, eligibleMembers } from "./channel-sends.ts";
import { listChannelMemories } from "./channel-memories.ts";
import { stageChannelSummary } from "./channel-summary.ts";
import { applyChannelTransfer, continueAfterLateParts, pausedAtLimit, continueAfterSubtasks, settles, waitsForDependency, wakeDependents } from "./channel-work.ts";
import { type Channel, type ChannelMessageRow, findMemberBot, lockChannel, publishChannelChange, writeChannelMessage } from "./channels.ts";
import { deferBusyBackgroundJob, isCurrentBackgroundJob, retireBackgroundJob, stageBackgroundJob, wakeChannelTaskWaiters } from "./job-outbox.ts";
import { stageMobilePush } from "./mobile-push.ts";
import { ownedRun } from "./run-fence.ts";
import { readRunResultText, TERMINAL_RUN_STATUSES } from "./run-result.ts";
import { createThread, lockThreadForWrite } from "./threads.ts";

export type { ChannelTaskRow, ChannelTaskWithRequest } from "./channel-task-rows.ts";
import type { ChannelTaskRow, ChannelTaskWithRequest } from "./channel-task-rows.ts";
type TaskScope = { userId: string; taskId: string };

export type AssignChannelTaskResult =
  | { status: "created" | "replayed"; task: ChannelTaskWithRequest }
  | { status: "not_found" | "bot_archived" | "not_member" | "operation_conflict" | "channel_archived" };

/** What the recipient reads: the channel messages since its previous task here, then the request. */
export interface ChannelTaskContext {
  attachmentSources?: ChannelMessageRow[];
  channel: { id: string; name: string; instructions: string; leadBotId: string | null };
  recipient: { botId: string; name: string };
  /** The other members, so the recipient can name them or give them work. */
  members: { botId: string; name: string }[];
  task: {
    id: string; kind: ChannelTaskRow["kind"]; rootInitiator: ChannelTaskRow["rootInitiator"]; resources: string[];
    requestedBy: { botId: string; name: string } | null;
  };
  /** Other members asked by the same request: each answers on its own. */
  peers: string[];
  /** The parts this one waited for, with their answers (posted after this request, so not in the history). */
  dependencies: { member: string; status: ChannelTaskRow["status"]; answer: string | null; message?: ChannelMessageRow }[];
  /** The facts the channel keeps for every member (channel_remember), oldest first. */
  memories: string[];
  /** What the members learn here stays in this group. */
  isolated: boolean;
  /** The group summary of the messages before the history, when this member has not read them. */
  summary: string | null;
  history: ChannelMessageRow[];
  /** Messages between the previous task and this one that the bounds left out. */
  earlierOmitted: boolean;
  /** The message the request replies to, when it is not in the history. */
  replyTo: ChannelMessageRow | null;
  request: ChannelMessageRow;
}

const taskKey = (scope: TaskScope) => and(eq(channelTasks.userId, scope.userId), eq(channelTasks.id, scope.taskId));

async function withRequest(db: Db | DbTransaction, task: ChannelTaskRow): Promise<ChannelTaskWithRequest> {
  const [request] = await db.select().from(channelMessages).where(and(
    eq(channelMessages.id, task.requestMessageId), eq(channelMessages.channelId, task.channelId), eq(channelMessages.userId, task.userId),
  ));
  if (!request) throw new Error("Channel task request message is missing");
  return { ...task, request };
}

/**
 * Writes a person's request to one member bot: the request message, the task and its dispatch job
 * commit together under the channel lock. The operation id makes a retry return the first result;
 * the same id with another recipient or text is a conflict. Membership is checked only for a new task.
 */
export async function assignChannelTask(db: Db, input: {
  userId: string; channelId: string; recipientBotId: string; operationId: string; text: string;
}): Promise<AssignChannelTaskResult> {
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, input.userId, input.channelId);
    if (!channel) return { status: "not_found" };
    // An operation id names one send, whichever endpoint made it (channel_sends).
    const fingerprint = assignFingerprint(input.recipientBotId, input.text);
    const [prior] = await tx.select().from(channelSends).where(and(
      eq(channelSends.userId, input.userId), eq(channelSends.channelId, channel.id), eq(channelSends.operationId, input.operationId),
    ));
    if (prior) {
      if (prior.fingerprint !== fingerprint) return { status: "operation_conflict" };
      const [task] = await tx.select().from(channelTasks).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.requestMessageId, prior.messageId)));
      return task ? { status: "replayed", task: await withRequest(tx, task) } : { status: "operation_conflict" };
    }
    if (channel.archivedAt) return { status: "channel_archived" };
    const [bot] = await tx.select().from(bots).where(and(eq(bots.id, input.recipientBotId), eq(bots.userId, input.userId))).for("share");
    if (!bot) return { status: "not_found" };
    if (bot.archivedAt) return { status: "bot_archived" };
    const [member] = await findMemberBot(tx, { kind: "bot", userId: input.userId, botId: bot.id }, channel.id);
    if (!member) return { status: "not_member" };
    const request = await writeChannelMessage(tx, channel, { kind: "person", userId: input.userId }, input.text);
    if (!request) throw new Error("The channel owner could not write a request");
    await tx.insert(channelSends).values({
      userId: input.userId, channelId: channel.id, operationId: input.operationId, fingerprint, messageId: request.id, routing: "addressed",
    });
    const [task] = await createChannelTasks(tx, channel, request, [bot.id], { operationId: input.operationId, rootInitiator: "person" });
    return { status: "created", task: task! };
  });
}

export async function getChannelTask(db: Db, scope: TaskScope & { channelId: string }): Promise<ChannelTaskWithRequest | undefined> {
  const [task] = await db.select().from(channelTasks).where(and(taskKey(scope), eq(channelTasks.channelId, scope.channelId)));
  return task && withRequest(db, task);
}

/**
 * The owner's tasks of one channel that are still queued or admitted, oldest first, with their
 * requests. Undefined when the channel is not the owner's. `limit + 1` rows tell whether more exist.
 */
export async function listOpenChannelTasks(db: Db, scope: { userId: string; channelId: string; limit: number }): Promise<{ tasks: ChannelTaskWithRequest[]; more: boolean } | undefined> {
  const [channel] = await db.select({ id: channels.id }).from(channels).where(and(eq(channels.userId, scope.userId), eq(channels.id, scope.channelId)));
  if (!channel) return undefined;
  const rows = await db.select({ task: channelTasks, request: channelMessages }).from(channelTasks).innerJoin(channelMessages, and(
    eq(channelMessages.id, channelTasks.requestMessageId), eq(channelMessages.channelId, channelTasks.channelId), eq(channelMessages.userId, channelTasks.userId),
  )).where(and(
    eq(channelTasks.userId, scope.userId), eq(channelTasks.channelId, channel.id), inArray(channelTasks.status, [...CHANNEL_TASK_OPEN_STATUSES]),
  )).orderBy(asc(channelTasks.createdAt), asc(channelTasks.id)).limit(scope.limit + 1);
  return { tasks: rows.slice(0, scope.limit).map(({ task, request }) => ({ ...task, request })), more: rows.length > scope.limit };
}

/** The pair's execution thread, created on first use. The caller holds the channel lock. */
export async function executionThread(tx: DbTransaction, channel: Channel, bot: Bot): Promise<Thread> {
  const [existing] = await tx.select({ thread: threads }).from(channelBotThreads).innerJoin(threads, and(
    eq(threads.id, channelBotThreads.threadId), eq(threads.userId, channelBotThreads.userId), eq(threads.botId, channelBotThreads.botId),
  )).where(and(eq(channelBotThreads.userId, channel.userId), eq(channelBotThreads.channelId, channel.id), eq(channelBotThreads.botId, bot.id), isNull(channelBotThreads.retiredAt)));
  if (existing) return existing.thread;
  const thread = await createThread(tx, { userId: channel.userId, botId: bot.id, title: `# ${channel.name}` });
  await tx.insert(channelBotThreads).values({ channelId: channel.id, userId: channel.userId, botId: bot.id, threadId: thread.id });
  return thread;
}

/**
 * The bounded history before the request, newest kept first within the bounds: messages after the
 * request of the previous task this thread ran (earlier ones are already in its transcript), and
 * never before the group's context reset. When that start is before the end of the group summary,
 * the summary stands in for the messages it covers: the history then starts after it, so
 * a summary never hides a newer message.
 */
async function taskContext(tx: DbTransaction, channel: Channel, recipient: string, task: ChannelTaskRow, threadId: string): Promise<ChannelTaskContext> {
  const [previous] = await tx.select({ seq: max(channelTasks.requestSeq).mapWith(Number) }).from(channelTasks).where(and(
    eq(channelTasks.userId, task.userId), eq(channelTasks.executionThreadId, threadId), lt(channelTasks.requestSeq, task.requestSeq),
  ));
  const seen = Math.max(previous?.seq ?? 0, channel.resetSeq);
  const summary = channel.summaryText && seen < channel.summaryThrough ? channel.summaryText : null;
  const after = summary ? Math.max(seen, channel.summaryThrough) : seen;
  const rows = await tx.select().from(channelMessages).where(and(
    eq(channelMessages.channelId, channel.id), eq(channelMessages.userId, task.userId),
    gt(channelMessages.seq, after), lt(channelMessages.seq, task.requestSeq), eq(channelMessages.kind, "message"),
  )).orderBy(desc(channelMessages.seq)).limit(CHANNEL_TASK_CONTEXT_MESSAGES);
  const history: ChannelMessageRow[] = [];
  let budget = CHANNEL_TASK_CONTEXT_CHARACTERS;
  for (const row of rows) {
    if (row.text.length > budget) break;
    budget -= row.text.length;
    history.unshift(row);
  }
  const [request] = await tx.select().from(channelMessages).where(and(eq(channelMessages.id, task.requestMessageId), eq(channelMessages.userId, task.userId)));
  if (!request) throw new Error("Channel task request message is missing");
  // Activity rows are not context, so the omitted count compares with the messages in the range.
  const [{ inRange } = { inRange: 0 }] = await tx.select({ inRange: sql<number>`count(*)::int` }).from(channelMessages).where(and(
    eq(channelMessages.channelId, channel.id), eq(channelMessages.userId, task.userId),
    gt(channelMessages.seq, after), lt(channelMessages.seq, task.requestSeq), eq(channelMessages.kind, "message"),
  ));
  const members = await eligibleMembers(tx, channel);
  const nameOf = (botId: string) => members.find((member) => member.botId === botId)?.name ?? "a former member";
  const peers = task.kind === "request"
    ? (await tx.select({ botId: channelTasks.recipientBotId }).from(channelTasks).where(and(
      eq(channelTasks.userId, task.userId), eq(channelTasks.requestMessageId, task.requestMessageId), eq(channelTasks.kind, "request"),
    ))).map((row) => row.botId).filter((botId) => botId !== task.recipientBotId).map(nameOf)
    : [];
  const parts = await tx.select().from(channelTasks).where(and(
    eq(channelTasks.userId, task.userId), eq(channelTasks.channelId, channel.id),
    or(task.dependsOn.length ? inArray(channelTasks.id, task.dependsOn) : undefined,
      task.kind === "continuation" && task.parentTaskId ? and(
        eq(channelTasks.parentTaskId, task.parentTaskId), inArray(channelTasks.kind, ["subtask", "reply"]),
        lt(channelTasks.createdAt, task.createdAt),
      ) : undefined,
      sql`false`),
  )).orderBy(asc(channelTasks.createdAt));
  const visibleMessages = and(eq(channelMessages.userId, task.userId), eq(channelMessages.channelId, channel.id),
    eq(channelMessages.kind, "message"), gt(channelMessages.seq, channel.resetSeq));
  const answers = await Promise.all(parts.map(async (row) => {
    const [answer] = row.resultMessageId ? await tx.select().from(channelMessages).where(and(
      visibleMessages, eq(channelMessages.id, row.resultMessageId),
    )) : [];
    return { member: nameOf(row.recipientBotId), status: row.status, answer: answer?.text ?? null, message: answer };
  }));
  let answerBudget = CHANNEL_TASK_CONTEXT_CHARACTERS;
  const dependencies = answers.map(({ answer, ...part }) => {
    if (!answer) return { ...part, answer };
    const text = answer.length <= answerBudget ? answer : answer.slice(0, answerBudget) + " [Read the rest in channel_history.]";
    answerBudget = Math.max(0, answerBudget - answer.length);
    return { ...part, answer: text };
  });
  const [parent] = task.kind === "continuation" && task.parentTaskId ? await tx.select({ requestId: channelTasks.requestMessageId })
    .from(channelTasks).where(and(eq(channelTasks.userId, task.userId), eq(channelTasks.channelId, channel.id),
      eq(channelTasks.id, task.parentTaskId))) : [];
  const [original] = parent ? await tx.select().from(channelMessages).where(and(visibleMessages, eq(channelMessages.id, parent.requestId))) : [];
  const sourceIds = [...new Set([...(
    request.sourceMessageIds ?? (request.replyToMessageId ? [request.replyToMessageId] : [])
  ), ...(original?.sourceMessageIds ?? [])])];
  const sourceRows = sourceIds.length ? await tx.select().from(channelMessages).where(and(visibleMessages, inArray(channelMessages.id, sourceIds))) : [];
  const attachmentSources = [...(original ? [original] : []), ...sourceRows];
  const [replyTo] = request.replyToMessageId && !history.some((row) => row.id === request.replyToMessageId)
    ? await tx.select().from(channelMessages).where(and(visibleMessages, eq(channelMessages.id, request.replyToMessageId)))
    : [];
  return {
    channel: { id: channel.id, name: channel.name, instructions: channel.instructions, leadBotId: channel.leadBotId },
    recipient: { botId: task.recipientBotId, name: recipient },
    members: members.map(({ botId, name }) => ({ botId, name })),
    task: { id: task.id, kind: task.kind, rootInitiator: task.rootInitiator, resources: task.resources, requestedBy: task.requestedByBotId
      ? { botId: task.requestedByBotId, name: task.requestedByBotId === request.authorBotId ? request.authorName ?? nameOf(task.requestedByBotId) : nameOf(task.requestedByBotId) }
      : null },
    peers, dependencies, attachmentSources, memories: (await listChannelMemories(tx, { userId: task.userId, channelId: channel.id })).map((memory) => memory.text),
    isolated: channel.isolated, summary, history, earlierOmitted: history.length < inRange, replyTo: replyTo ?? null, request,
  };
}

/** Apply the same readiness rules to local candidates and to older waiters in other channels. */
function readyChannelTask(tx: DbTransaction, userId: string) {
  const busy = alias(channelTasks, "active_assignment");
  const dependency = alias(channelTasks, "dependency");
  const member = tx.select({ id: bots.id }).from(channelMembers).innerJoin(bots, and(
    eq(bots.id, channelMembers.botId), eq(bots.userId, userId),
  )).where(and(
    eq(channelMembers.userId, userId), eq(channelMembers.channelId, channelTasks.channelId),
    eq(channelMembers.botId, channelTasks.recipientBotId), isNull(bots.archivedAt),
  ));
  const blockedThread = tx.select({ id: threads.id }).from(channelBotThreads).innerJoin(threads, and(
    eq(threads.id, channelBotThreads.threadId), eq(threads.userId, channelBotThreads.userId),
  )).where(and(
    eq(channelBotThreads.userId, userId), eq(channelBotThreads.channelId, channelTasks.channelId),
    eq(channelBotThreads.botId, channelTasks.recipientBotId), isNull(channelBotThreads.retiredAt),
    or(isNotNull(threads.archivedAt),
      exists(tx.select({ id: runs.id }).from(runs).where(and(eq(runs.threadId, threads.id), eq(runs.status, "running")))),
      exists(tx.select({ id: runInterrupts.id }).from(runInterrupts).where(and(
        eq(runInterrupts.threadId, threads.id), eq(runInterrupts.userId, userId),
        eq(runInterrupts.status, "pending"), gt(runInterrupts.expiresAt, sql`now()`),
      ))),
    ),
  ));
  return and(
    eq(channelTasks.userId, userId), eq(channelTasks.status, "queued"), exists(member),
    notExists(tx.select({ id: busy.id }).from(busy).where(and(
      eq(busy.userId, userId), eq(busy.recipientBotId, channelTasks.recipientBotId), eq(busy.status, "admitted"),
    ))),
    notExists(tx.select({ id: dependency.id }).from(dependency).where(and(
      eq(dependency.userId, userId), eq(dependency.channelId, channelTasks.channelId), sql`${dependency.id} = any(${channelTasks.dependsOn})`,
      inArray(dependency.status, [...CHANNEL_TASK_OPEN_STATUSES]),
    ))),
    notExists(blockedThread),
  );
}

/** Only ready waiters keep a FIFO place ahead of another task. */
async function readyResourceWaiters(tx: DbTransaction, userId: string) {
  const active = alias(channelTasks, "channel_capacity");
  return tx.select({ id: channelTasks.id, resources: channelTasks.resources }).from(channelTasks).innerJoin(channels, and(
    eq(channels.id, channelTasks.channelId), eq(channels.userId, userId), isNull(channels.archivedAt),
  )).where(and(
    isNotNull(channelTasks.resourceWaitStartedAt), readyChannelTask(tx, userId),
    notExists(tx.select({ id: active.id }).from(active).where(and(
      eq(active.userId, userId), eq(active.channelId, channelTasks.channelId), eq(active.status, "admitted"),
    )).offset(CHANNEL_PARALLEL_LIMIT - 1)),
  )).orderBy(asc(channelTasks.resourceWaitStartedAt), asc(channelTasks.id));
}

/**
 * Fill the channel's free places with ready candidates, oldest first, favoring a person's
 * request when none runs. A candidate held back by resources takes no place in the channel.
 */
async function nextChannelTask(tx: DbTransaction, channel: Channel, taskId: string): Promise<"ready" | "resource_wait" | "blocked"> {
  const parent = alias(channelTasks, "continuation_parent");
  const continuesPersonRequest = exists(tx.select({ id: parent.id }).from(parent).where(and(
    eq(parent.userId, channel.userId), eq(parent.channelId, channel.id), eq(parent.id, channelTasks.parentTaskId),
    eq(parent.kind, "request"), eq(parent.rootInitiator, "person"),
  )));
  const answersPerson = sql<boolean>`(${channelTasks.rootInitiator} = 'person' and (
    ${channelTasks.kind} = 'request' or (${channelTasks.kind} = 'continuation' and ${continuesPersonRequest})
  ))`;
  const active = await tx.select({ answersPerson }).from(channelTasks).where(and(
    eq(channelTasks.userId, channel.userId), eq(channelTasks.channelId, channel.id), eq(channelTasks.status, "admitted"),
  )).limit(CHANNEL_PARALLEL_LIMIT);
  let places = CHANNEL_PARALLEL_LIMIT - active.length;
  if (places === 0) return "blocked";

  const candidates = await tx.select({ id: channelTasks.id, resources: channelTasks.resources }).from(channelTasks).where(and(
    eq(channelTasks.channelId, channel.id), readyChannelTask(tx, channel.userId),
  )).orderBy(...(active.some((task) => task.answersPerson) ? [] : [desc(answersPerson)]), asc(channelTasks.createdAt), asc(channelTasks.id));
  if (!candidates.some((task) => task.id === taskId)) return "blocked";

  const hasReservations = candidates.some(({ resources }) => hasResourceReservations(resources));
  const holders = hasReservations ? await tx.select({ resources: channelTasks.resources }).from(channelTasks).where(and(
    eq(channelTasks.userId, channel.userId), eq(channelTasks.status, "admitted"), sql`cardinality(${channelTasks.resources}) > 0`,
  )) : [];
  const waiters = hasReservations ? await readyResourceWaiters(tx, channel.userId) : [];
  for (const candidate of candidates) {
    let blocked = holders.some((holder) => resourcesConflict(candidate.resources, holder.resources));
    for (const waiter of waiters) {
      if (blocked || waiter.id === candidate.id) break;
      blocked = resourcesConflict(candidate.resources, waiter.resources);
    }
    if (candidate.id === taskId) return blocked ? "resource_wait" : "ready";
    if (!blocked) places -= 1;
    if (places === 0) break;
  }
  return "blocked";
}

/** Admission, the task's run link, and retirement of the outbox receipt commit together. */
export async function dispatchChannelTask(db: Db, scope: TaskScope, jobReceipt: JobReceipt, admit: (
  tx: DbTransaction, input: { bot: Bot; thread: Thread; context: ChannelTaskContext },
) => Promise<{ runId: string } | undefined>): Promise<void> {
  if (jobReceipt.userId !== scope.userId || jobReceipt.key !== backgroundJobKey({ name: "channel.task", payload: scope })) return;
  await db.transaction(async (tx) => {
    const [located] = await tx.select({ channelId: channelTasks.channelId }).from(channelTasks).where(taskKey(scope));
    const channel = located && await lockChannel(tx, scope.userId, located.channelId);
    if (channel) await lockChannelScheduling(tx, channel.userId);
    if (!(await isCurrentBackgroundJob(tx, jobReceipt))) return;
    if (!await lockActorAccess(tx, scope.userId)) { await retireBackgroundJob(tx, jobReceipt); return; }
    const [task] = channel ? await tx.select().from(channelTasks).where(taskKey(scope)).for("update") : [];
    if (channel && task?.status === "queued" && channel.archivedAt) {
      await tx.update(channelTasks).set({ status: "discarded", discardReason: "channel_archived", resourceWaitStartedAt: null, updatedAt: sql`clock_timestamp()` }).where(taskKey(scope));
      await wakeDependents(tx, channel, task.id);
    } else if (channel && task?.status === "queued" && await waitsForDependency(tx, task)) {
      // It waits for another part: that part's end offers it again (wakeDependents), so this job retires.
    } else if (channel && task?.status === "queued") {
      const [member] = await findMemberBot(tx, { kind: "bot", userId: scope.userId, botId: task.recipientBotId }, channel.id).for("share", { of: bots });
      const [bot] = member ? await tx.select().from(bots).where(and(eq(bots.userId, scope.userId), eq(bots.id, task.recipientBotId))) : [];
      const thread = bot && await executionThread(tx, channel, bot);
      if (!bot || !thread || thread.archivedAt) {
        await tx.update(channelTasks).set({ status: "discarded", discardReason: "recipient_unavailable", resourceWaitStartedAt: null, updatedAt: sql`clock_timestamp()` }).where(taskKey(scope));
        await wakeDependents(tx, channel, task.id);
      } else {
        // Register the wait under the same thread lock used by run settlement.
        await lockThreadForWrite(tx, { userId: scope.userId, threadId: thread.id });
        if (!(await isCurrentBackgroundJob(tx, jobReceipt))) return;
        const dispatch = await nextChannelTask(tx, channel, task.id);
        if (dispatch === "resource_wait" && task.resourceWaitStartedAt === null) {
          await tx.update(channelTasks).set({ resourceWaitStartedAt: sql`clock_timestamp()` }).where(taskKey(scope));
        }
        const admitted = dispatch === "ready"
          ? await admit(tx, { bot, thread, context: await taskContext(tx, channel, member!.name, task, thread.id) })
          : undefined;
        if (!admitted) {
          // A channel result also re-offers queued tasks and resource waiters.
          await deferBusyBackgroundJob(tx, jobReceipt, { threadId: thread.id });
          return;
        }
        await tx.update(channelTasks).set({
          status: "admitted", executionThreadId: thread.id, runId: admitted.runId, resourceWaitStartedAt: null, updatedAt: sql`clock_timestamp()`,
        }).where(taskKey(scope));
      }
    }
    if (channel) await publishChannelChange(tx, channel);
    if (!(await retireBackgroundJob(tx, jobReceipt))) throw new Error("Channel task job was replaced during dispatch");
  });
}

/** An approval continuation answers the same task: the task follows the run that will finish it. */
export async function inheritChannelTaskRun(tx: DbTransaction, scope: { userId: string; threadId: string; runId: string }, interruptedRunIds: readonly string[]): Promise<void> {
  if (interruptedRunIds.length === 0) return;
  const moved = await tx.update(channelTasks).set({ runId: scope.runId, updatedAt: sql`clock_timestamp()` }).where(and(
    eq(channelTasks.userId, scope.userId), eq(channelTasks.executionThreadId, scope.threadId),
    inArray(channelTasks.runId, [...interruptedRunIds]), eq(channelTasks.status, "admitted"),
  )).returning({ id: channelTasks.id });
  if (moved.length > 1) throw new Error("An approval cannot merge channel tasks");
}

/** Called by each terminal writer in its own transaction, like stageBotReply. */
export async function stageChannelTaskResult(tx: DbTransaction, userId: string, run: Run): Promise<boolean> {
  if (!run.finishedAt || !TERMINAL_RUN_STATUSES.includes(run.status)) return false;
  const [task] = await tx.select({ id: channelTasks.id }).from(channelTasks).where(and(
    eq(channelTasks.userId, userId), eq(channelTasks.executionThreadId, run.threadId), eq(channelTasks.runId, run.id), eq(channelTasks.status, "admitted"),
  ));
  if (!task) return false;
  await stageBackgroundJob(tx, { job: { name: "channel.result", payload: { userId, taskId: task.id, runId: run.id } }, availableAt: run.finishedAt });
  return true;
}

/**
 * Posts a finished run's answer to the channel as the recipient bot, with postNote semantics: the
 * write permission is checked again and only history is written, no task or run. The task's
 * admitted status is the once-only key, so a retried job writes nothing more.
 */
export async function postChannelTaskResult(db: Db, scope: TaskScope & { runId: string }, jobReceipt: JobReceipt): Promise<void> {
  if (jobReceipt.userId !== scope.userId || jobReceipt.key !== backgroundJobKey({ name: "channel.result", payload: scope })) return;
  await db.transaction(async (tx) => {
    const [located] = await tx.select({ channelId: channelTasks.channelId }).from(channelTasks).where(taskKey(scope));
    const channel = located && await lockChannel(tx, scope.userId, located.channelId);
    if (channel) await lockChannelScheduling(tx, channel.userId);
    if (!(await isCurrentBackgroundJob(tx, jobReceipt))) return;
    if (!await lockActorAccess(tx, scope.userId)) { await retireBackgroundJob(tx, jobReceipt); return; }
    const [task] = channel ? await tx.select().from(channelTasks).where(taskKey(scope)).for("update") : [];
    if (channel && task?.status === "admitted" && task.runId === scope.runId && task.executionThreadId) {
      const runScope = { userId: scope.userId, threadId: task.executionThreadId, runId: scope.runId };
      const [run] = await tx.select({ status: runs.status, initiator: runs.initiator, taskId: runs.taskId, botMessage: runs.botMessage, stopRequestedAt: runs.stopRequestedAt })
        .from(runs).where(ownedRun(runScope));
      if (run && TERMINAL_RUN_STATUSES.includes(run.status)) {
        // A run a person stopped says nothing in the group: the task shows Stopped and waits
        // above the composer with Continue. Any other end replies to its request, so each bot's
        // answer shows under the message that asked it.
        // A result the member posted with channel_result is the task's answer, however the run ended.
        const posted = task.resultMessageId !== null;
        // Stopped because its root reached the assignment limit: it waits paused for the person. A turn
        // that ended on its own before the limit's stop reached it waits the same way, so the tree pauses
        // whole however the race went.
        const paused = (run.status === "cancelled" || run.stopRequestedAt !== null) && !posted && task.settledAt === null
          && await pausedAtLimit(tx, channel, task.id);
        const stopped = run.status === "cancelled" || paused;
        if (task.pendingTransfer && !stopped) {
          // channel_transfer: the task goes to the recipient instead of answering now.
          await applyChannelTransfer(tx, channel, task);
          await wakeResourceWaiters(tx, scope.userId, task.resources);
          await wakeChannelTaskWaiters(tx, task);
          await publishChannelChange(tx, channel);
          if (!(await retireBackgroundJob(tx, jobReceipt))) throw new Error("Channel result job was replaced while posting");
          return;
        }
        const text = stopped || posted ? null : await readRunResultText(tx, { ...runScope, status: run.status }, CHANNEL_MESSAGE_MAX_CHARACTERS);
        const result = text === null ? undefined
          : await writeChannelMessage(tx, channel, { kind: "bot", userId: scope.userId, botId: task.recipientBotId }, text, {
            replyToMessageId: task.requestMessageId, attachments: await listReplyAttachments(tx, runScope),
          });
        const status = paused ? "paused" : posted ? "completed" : run.status as Extract<ChannelTaskStatus, "completed" | "failed" | "cancelled">;
        await tx.update(channelTasks).set({
          status, resultMessageId: posted ? task.resultMessageId : result?.id ?? null, pendingTransfer: null,
          discardReason: paused ? "assignment_limit" : posted || result || stopped ? null : "result_unwritable", updatedAt: sql`clock_timestamp()`,
        }).where(taskKey(scope));
        const internal = run.botMessage !== null && run.botMessage.replyToMessageId === undefined;
        if (!stopped && !internal && run.initiator !== "routine" && !run.taskId && (result || posted || run.status === "failed")) {
          await stageMobilePush(tx, { userId: scope.userId, threadId: task.executionThreadId, subjectId: scope.runId, kind: "reply" });
        }
        await wakeDependents(tx, channel, task.id);
        await wakeResourceWaiters(tx, scope.userId, task.resources);
        await wakeChannelTaskWaiters(tx, task);
        // A completed part, or an answered reply, is settled: stopped or failed work waits for
        // the person with Continue, Reassign or Cancel, and its giver waits with it.
        if ((task.kind === "subtask" || task.kind === "reply") && task.parentTaskId && settles({ kind: task.kind, status })) {
          const [answer] = result ? [result] : posted ? await tx.select().from(channelMessages).where(eq(channelMessages.id, task.resultMessageId!)) : [];
          await continueAfterSubtasks(tx, channel, task, answer);
        }
        if (!stopped) await continueAfterLateParts(tx, channel, { ...task, status });
        // The group summary folds older messages once the history outgrows a member's packet.
        if (result || posted) await stageChannelSummary(tx, { userId: scope.userId, channelId: channel.id, botId: task.recipientBotId });
      }
    }
    if (channel) await publishChannelChange(tx, channel);
    if (!(await retireBackgroundJob(tx, jobReceipt))) throw new Error("Channel result job was replaced while posting");
  });
}

/** The pair's execution thread, created on first use under the channel lock (the lead's routing call books its usage there). */
export async function ensureChannelExecutionThread(db: Db, scope: { userId: string; channelId: string; botId: string }): Promise<Thread | undefined> {
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, scope.userId, scope.channelId);
    const [bot] = channel ? await tx.select().from(bots).where(and(eq(bots.userId, scope.userId), eq(bots.id, scope.botId))) : [];
    return channel && bot ? executionThread(tx, channel, bot) : undefined;
  });
}

/** The channel task a run answers, while it runs; undefined for any other run. */
export async function currentChannelTask(db: Db | DbTransaction, scope: { userId: string; threadId: string; runId: string }): Promise<ChannelTaskRow | undefined> {
  const [task] = await db.select().from(channelTasks).where(and(
    eq(channelTasks.userId, scope.userId), eq(channelTasks.executionThreadId, scope.threadId), eq(channelTasks.runId, scope.runId), eq(channelTasks.status, "admitted"),
  ));
  return task;
}

/** Whether the thread is a channel's execution thread (its runs get the channel tools). */
export async function isChannelExecutionThread(db: Db | DbTransaction, scope: { userId: string; threadId: string }): Promise<boolean> {
  const [row] = await db.select({ threadId: channelBotThreads.threadId }).from(channelBotThreads)
    .where(and(eq(channelBotThreads.userId, scope.userId), eq(channelBotThreads.threadId, scope.threadId)));
  return row !== undefined;
}

/** A subtask a member already gave under this operation id (a retried tool call). */
export async function channelTaskByOperation(db: Db | DbTransaction, scope: { userId: string; operationId: string }): Promise<ChannelTaskRow | undefined> {
  const [task] = await db.select().from(channelTasks).where(and(eq(channelTasks.userId, scope.userId), eq(channelTasks.operationId, scope.operationId)));
  return task;
}

/** The group whose work a thread carries, when it is a channel execution thread (the chat shows where its work comes from). */
export async function executionThreadChannel(db: Db, scope: { userId: string; threadId: string }): Promise<{ channelId: string; channelName: string; botId: string } | undefined> {
  const [row] = await db.select({ channelId: channels.id, channelName: channels.name, botId: channelBotThreads.botId }).from(channelBotThreads)
    .innerJoin(channels, and(eq(channels.id, channelBotThreads.channelId), eq(channels.userId, channelBotThreads.userId)))
    .where(and(eq(channelBotThreads.userId, scope.userId), eq(channelBotThreads.threadId, scope.threadId)));
  return row;
}
