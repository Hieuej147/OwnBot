import { listReplyAttachments } from "./artifacts.ts";
import { hasRunLease } from "./run-fence.ts";
import { completionAfter, storedCallTarget } from "@ownbot/contracts";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, not, or, sql } from "drizzle-orm";
import { ASK_UI_TOOL, ASK_USER_TOOL, ATTACHMENTS_MAX_COUNT, type Attachment, type RunLease, CHANNEL_ASSIGNMENT_LIMIT, CHANNEL_REPLY_LIMIT, CHANNEL_TASK_OPEN_STATUSES, ChannelTaskResourcesSchema, mentionTag, plainMentionText, type ConfirmBlock, type InterruptQuestions, type SkillApprovalPreview } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { channelMessages, channels, channelTasks, externalEffects, messages, runInterrupts, runs, threads, users } from "../schema.ts";
import { type Channel, type ChannelMessageRow, lockChannel, publishChannelChange, writeChannelMessage } from "./channels.ts";
import { createChannelTasks, eligibleMembers } from "./channel-sends.ts";
import { stageBackgroundJob } from "./job-outbox.ts";
import type { ChannelTaskRow, ChannelTaskWithRequest } from "./channel-task-rows.ts";
import { validAssignmentDependencies } from "./channel-dependencies.ts";

/** The task a member's work belongs to: a continuation carries on the task it continues. */
function logicalTask(task: Pick<ChannelTaskRow, "id" | "kind" | "parentTaskId">): string {
  return task.kind === "continuation" ? task.parentTaskId! : task.id;
}

/** Follow the existing scoped parent links up to the root, then read its whole tree. */
async function assignmentTree(tx: DbTransaction, channel: Channel, taskId: string) {
  return tx.execute<Pick<ChannelTaskRow, "id" | "parentTaskId" | "kind" | "dependsOn">>(sql`
    with recursive ancestors as (
      select id, parent_task_id, kind, depends_on from channel_tasks
      where user_id = ${channel.userId} and channel_id = ${channel.id} and id = ${taskId}
      union all
      select task.id, task.parent_task_id, task.kind, task.depends_on from channel_tasks task
      join ancestors on task.id = ancestors.parent_task_id
      where task.user_id = ${channel.userId} and task.channel_id = ${channel.id}
    ), tree as (
      select * from ancestors where parent_task_id is null
      union all
      select task.id, task.parent_task_id, task.kind, task.depends_on from channel_tasks task
      join tree on task.parent_task_id = tree.id
      where task.user_id = ${channel.userId} and task.channel_id = ${channel.id}
    )
    select id, parent_task_id as "parentTaskId", kind, depends_on as "dependsOn" from tree
  `);
}

export type AssignSubtaskResult =
  | { status: "created" | "replayed"; task: ChannelTaskWithRequest }
  | { status: "paused"; runs: { threadId: string; runId: string }[] }
  | { status: "not_running" | "not_member" | "self" | "channel_archived" | "bad_dependency" | "bad_source" | "bad_resources" | "reply_turn" };

/**
 * A member running `fromTaskId` gives part of it to another member: a message from the member that
 * names the recipient (so the group sees it) and a subtask that waits in the recipient's queue.
 * When every subtask of the task has ended, the member gets one continuation turn with the answers.
 * The member identity comes from the running task, never from the model. A retried tool call (same
 * operation id) returns the same subtask.
 */
type ChannelFiles = { attachments?: Attachment[]; lease?: RunLease };

export async function assignChannelSubtask(db: Db, input: {
  userId: string; fromTaskId: string; fromRunId: string; recipientBotId: string; text: string; operationId: string;
  /** What the member expects back; it closes the request message. */
  expectedResult: string;
  sourceMessageIds: readonly string[];
  /** Tasks of this root that must end first; their answers come with the request. */
  dependsOn?: readonly string[];
  resources?: readonly string[];
} & ChannelFiles): Promise<AssignSubtaskResult> {
  return db.transaction(async (tx) => {
    const [located] = await tx.select({ channelId: channelTasks.channelId }).from(channelTasks).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.id, input.fromTaskId)));
    const channel = located && await lockChannel(tx, input.userId, located.channelId);
    const [from] = channel ? await tx.select().from(channelTasks).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.id, input.fromTaskId))) : [];
    if (!channel || !from || from.status !== "admitted" || from.runId !== input.fromRunId) return { status: "not_running" };
    const [prior] = await tx.select().from(channelTasks).where(and(
      eq(channelTasks.userId, input.userId), eq(channelTasks.channelId, channel.id), eq(channelTasks.operationId, input.operationId), eq(channelTasks.recipientBotId, input.recipientBotId),
    ));
    if (prior) {
      const [request] = await tx.select().from(channelMessages).where(and(
        eq(channelMessages.userId, input.userId), eq(channelMessages.channelId, channel.id), eq(channelMessages.id, prior.requestMessageId),
      ));
      return { status: "replayed", task: { ...prior, request: request! } };
    }
    if (from.kind === "reply") return { status: "reply_turn" };
    if (input.lease && !(await hasRunLease(tx, input.lease, { allowStop: false }))) return { status: "not_running" };
    if (channel.archivedAt) return { status: "channel_archived" };
    if (input.recipientBotId === from.recipientBotId) return { status: "self" };
    const eligible = await eligibleMembers(tx, channel);
    const recipient = eligible.find((member) => member.botId === input.recipientBotId);
    if (!recipient || !eligible.some((member) => member.botId === from.recipientBotId)) return { status: "not_member" };
    const parentTaskId = logicalTask(from);
    const tree = await assignmentTree(tx, channel, parentTaskId);
    const root = await rootTask(tx, channel, from.id);
    if (root.assignmentCount >= CHANNEL_ASSIGNMENT_LIMIT) return { status: "paused", runs: await pauseTree(tx, channel, root) };
    const dependsOn = [...new Set((input.dependsOn ?? []).map((id) => id.toLowerCase()))];
    if (!validAssignmentDependencies(tree, parentTaskId, from.id, dependsOn)) return { status: "bad_dependency" };
    const resources = ChannelTaskResourcesSchema.safeParse(input.resources ?? []);
    if (!resources.success) return { status: "bad_resources" };
    if (input.sourceMessageIds.length === 0 || input.sourceMessageIds.length > 20) return { status: "bad_source" };
    const sources = [...new Set(input.sourceMessageIds.map((id) => id.toLowerCase()))];
    const visible = await tx.select({ id: channelMessages.id }).from(channelMessages).where(and(
      eq(channelMessages.userId, input.userId), eq(channelMessages.channelId, channel.id), eq(channelMessages.kind, "message"), gt(channelMessages.seq, channel.resetSeq), inArray(channelMessages.id, sources),
    ));
    if (visible.length !== sources.length) return { status: "bad_source" };
    const message = await writeChannelMessage(tx, channel, { kind: "bot", userId: input.userId, botId: from.recipientBotId },
      `${mentionTag(recipient.name, recipient.botId)} ${input.text}\n\nExpected result: ${input.expectedResult}`, { replyToMessageId: sources[0]!, sourceMessageIds: sources, attachments: input.attachments });
    if (!message) return { status: "not_member" };
    const [task] = await createChannelTasks(tx, channel, message, [recipient.botId], {
      operationId: input.operationId, rootInitiator: from.rootInitiator, kind: "subtask", parentTaskId, requestedByBotId: from.recipientBotId,
      dependsOn, resources: resources.data,
    });
    await countAssignment(tx, root);
    return { status: "created", task: task! };
  });
}

/**
 * The root reached the assignment limit: its queued work pauses, and its running work is
 * returned for the caller to stop; those runs end paused too (the root's counter says so). The person
 * continues or reassigns it. The caller holds the channel lock.
 */
async function pauseTree(tx: DbTransaction, channel: Channel, root: ChannelTaskRow): Promise<{ threadId: string; runId: string }[]> {
  const ids = (await assignmentTree(tx, channel, root.id)).map((row) => row.id);
  const inTree = and(eq(channelTasks.userId, channel.userId), inArray(channelTasks.id, ids));
  await tx.update(channelTasks).set({ status: "paused", discardReason: "assignment_limit", resourceWaitStartedAt: null, settledAt: null, updatedAt: sql`clock_timestamp()` })
    .where(and(inTree, eq(channelTasks.status, "queued")));
  const running = await tx.select().from(channelTasks).where(and(inTree, eq(channelTasks.status, "admitted")));
  await publishChannelChange(tx, channel);
  return running.map((task) => ({ threadId: task.executionThreadId!, runId: task.runId! }));
}

/** Whether a task's root is paused at the assignment limit: a run of it that stops ends paused. */
export async function pausedAtLimit(tx: DbTransaction, channel: Channel, taskId: string): Promise<boolean> {
  return (await rootTask(tx, channel, taskId)).assignmentCount >= CHANNEL_ASSIGNMENT_LIMIT;
}

/** An assignment or a transfer counts against its root's limit. */
async function countAssignment(tx: DbTransaction, root: ChannelTaskRow): Promise<void> {
  await tx.update(channelTasks).set({ assignmentCount: sql`${channelTasks.assignmentCount} + 1` })
    .where(and(eq(channelTasks.userId, root.userId), eq(channelTasks.id, root.id)));
}

/**
 * After a subtask ends: when no other subtask of the same task is still open, the member that gave
 * them continues its task once, with the last answer as its request (each answer is in the history
 * it reads). The caller holds the channel lock.
 */
export async function continueAfterSubtasks(tx: DbTransaction, channel: Channel, child: ChannelTaskRow, result: ChannelMessageRow | undefined): Promise<void> {
  const parentId = child.parentTaskId!;
  const siblings = await tx.select({ id: channelTasks.id, status: channelTasks.status, kind: channelTasks.kind }).from(channelTasks).where(and(
    eq(channelTasks.userId, channel.userId), eq(channelTasks.parentTaskId, parentId),
    or(inArray(channelTasks.status, [...CHANNEL_TASK_OPEN_STATUSES]), waitingStopped(channel.userId, channel.id)),
  ));
  if (siblings.some((row) => row.id !== child.id)) return;
  const operationId = `continuation:${child.id}`;
  const [started] = await tx.select({ id: channelTasks.id }).from(channelTasks).where(and(
    eq(channelTasks.userId, channel.userId), eq(channelTasks.channelId, channel.id), eq(channelTasks.operationId, operationId),
  ));
  if (started) return;
  const [parent] = await tx.select().from(channelTasks).where(and(eq(channelTasks.userId, channel.userId), eq(channelTasks.id, parentId)));
  if (!parent) return;
  const [request] = result ? [result] : await tx.select().from(channelMessages).where(eq(channelMessages.id, child.requestMessageId));
  await createChannelTasks(tx, channel, request!, [parent.recipientBotId], {
    operationId, rootInitiator: parent.rootInitiator, kind: "continuation", parentTaskId: parentId,
    requestedByBotId: child.recipientBotId, resources: parent.resources,
  });
}

/** Work the member gave from this task that has not settled: an open part or reply, or one that waits stopped. */
async function unsettledChildren(tx: DbTransaction, channel: Channel, task: ChannelTaskRow) {
  return tx.select({ id: channelTasks.id, kind: channelTasks.kind, recipientBotId: channelTasks.recipientBotId }).from(channelTasks).where(and(
    eq(channelTasks.userId, channel.userId), eq(channelTasks.parentTaskId, logicalTask(task)), ne(channelTasks.kind, "continuation"),
    or(inArray(channelTasks.status, [...CHANNEL_TASK_OPEN_STATUSES]), waitingStopped(channel.userId, channel.id)),
  ));
}

export type PostChannelResultOutcome =
  | { status: "too_many_files" }
  | { status: "posted" | "replayed"; messageId: string }
  | { status: "not_running" | "reply_turn" | "channel_archived" | "not_member" }
  | { status: "waiting"; kind: string; recipientBotId: string };

/**
 * channel_result: the member posts its task's result in the group now, once. The task keeps
 * it as its result, so the end of the run posts nothing more and the task completes. Refused while a
 * part or reply it gave has not settled: the member continues with that answer in a later turn.
 */
export async function postChannelResult(db: Db, input: { userId: string; taskId: string; runId: string; text: string } & ChannelFiles): Promise<PostChannelResultOutcome> {
  return db.transaction(async (tx) => {
    const [located] = await tx.select({ channelId: channelTasks.channelId }).from(channelTasks).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.id, input.taskId)));
    const channel = located && await lockChannel(tx, input.userId, located.channelId);
    const [task] = channel ? await tx.select().from(channelTasks).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.id, input.taskId))).for("update") : [];
    if (!channel || !task || task.status !== "admitted" || task.runId !== input.runId) return { status: "not_running" };
    const completion = task.resultMessageId ? "proposed_done" : "open";
    if (completionAfter(completion, "bot_proposes") === completion && task.resultMessageId) {
      return { status: "replayed", messageId: task.resultMessageId };
    }
    if (task.kind === "reply") return { status: "reply_turn" };
    if (input.lease && !(await hasRunLease(tx, input.lease, { allowStop: false }))) return { status: "not_running" };
    if (channel.archivedAt) return { status: "channel_archived" };
    const [unsettled] = await unsettledChildren(tx, channel, task);
    if (unsettled) return { status: "waiting", kind: unsettled.kind, recipientBotId: unsettled.recipientBotId };
    const replyFiles = task.executionThreadId ? await listReplyAttachments(tx, {
      userId: input.userId, threadId: task.executionThreadId, runId: input.runId,
    }) : [];
    const attachments = [...new Map([...replyFiles, ...(input.attachments ?? [])].map((file) => [file.artifactId, file])).values()];
    if (attachments.length > ATTACHMENTS_MAX_COUNT) return { status: "too_many_files" };
    const message = await writeChannelMessage(tx, channel, { kind: "bot", userId: input.userId, botId: task.recipientBotId }, input.text, { replyToMessageId: task.requestMessageId, attachments });
    if (!message) return { status: "not_member" };
    await tx.update(channelTasks).set({ resultMessageId: message.id, updatedAt: sql`clock_timestamp()` }).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.id, task.id)));
    await publishChannelChange(tx, channel);
    return { status: "posted", messageId: message.id };
  });
}

/** The root of a task's tree, by the scoped parent links. */
async function rootTask(tx: DbTransaction, channel: Channel, taskId: string): Promise<ChannelTaskRow> {
  let [task] = await tx.select().from(channelTasks).where(and(eq(channelTasks.userId, channel.userId), eq(channelTasks.id, taskId)));
  while (task?.parentTaskId) [task] = await tx.select().from(channelTasks).where(and(eq(channelTasks.userId, channel.userId), eq(channelTasks.id, task.parentTaskId)));
  if (!task) throw new Error("Channel task tree is broken");
  return task;
}

/** Member replies made under every root that this request message started. */
async function repliesForRequest(tx: DbTransaction, channel: Channel, requestMessageId: string): Promise<number> {
  const [row] = await tx.execute<{ total: number }>(sql`
    with recursive tree as (
      select id, kind from channel_tasks
      where user_id = ${channel.userId} and channel_id = ${channel.id} and request_message_id = ${requestMessageId} and parent_task_id is null
      union all
      select task.id, task.kind from channel_tasks task join tree on task.parent_task_id = tree.id
      where task.user_id = ${channel.userId} and task.channel_id = ${channel.id}
    )
    select count(*)::int as total from tree where kind = 'reply'
  `);
  return row?.total ?? 0;
}

export type ChannelReplyOutcome =
  | { status: "created" | "replayed"; task: ChannelTaskWithRequest; recipientName: string }
  | { status: "not_running" | "reply_turn" | "result_posted" | "channel_archived" | "bad_target" | "own_message" | "not_member" | "limit" };

/**
 * channel_reply: the member replies in the group to another member's message, and that
 * member gets one turn to answer it (a reply task). The member that replied continues its task with
 * the answer, as after a part it gave. A request allows CHANNEL_REPLY_LIMIT member replies.
 */
export async function replyInChannel(db: Db, input: { userId: string; taskId: string; runId: string; messageId: string; text: string; operationId: string } & ChannelFiles): Promise<ChannelReplyOutcome> {
  return db.transaction(async (tx) => {
    const [located] = await tx.select({ channelId: channelTasks.channelId }).from(channelTasks).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.id, input.taskId)));
    const channel = located && await lockChannel(tx, input.userId, located.channelId);
    const [from] = channel ? await tx.select().from(channelTasks).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.id, input.taskId))) : [];
    if (!channel || !from || from.status !== "admitted" || from.runId !== input.runId) return { status: "not_running" };
    const members = await eligibleMembers(tx, channel);
    const nameOf = (botId: string) => members.find((member) => member.botId === botId)?.name ?? "a former member";
    const [prior] = await tx.select().from(channelTasks).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.channelId, channel.id), eq(channelTasks.operationId, input.operationId)));
    if (prior) {
      const [request] = await tx.select().from(channelMessages).where(eq(channelMessages.id, prior.requestMessageId));
      return { status: "replayed", task: { ...prior, request: request! }, recipientName: nameOf(prior.recipientBotId) };
    }
    if (from.kind === "reply") return { status: "reply_turn" };
    if (from.resultMessageId) return { status: "result_posted" };
    if (input.lease && !(await hasRunLease(tx, input.lease, { allowStop: false }))) return { status: "not_running" };
    if (channel.archivedAt) return { status: "channel_archived" };
    const [target] = await tx.select().from(channelMessages).where(and(
      eq(channelMessages.userId, input.userId), eq(channelMessages.channelId, channel.id), eq(channelMessages.id, input.messageId.toLowerCase()), eq(channelMessages.kind, "message"), gt(channelMessages.seq, channel.resetSeq),
    ));
    if (!target || target.authorKind !== "bot" || !target.authorBotId) return { status: "bad_target" };
    if (target.authorBotId === from.recipientBotId) return { status: "own_message" };
    if (!members.some((member) => member.botId === target.authorBotId) || !members.some((member) => member.botId === from.recipientBotId)) return { status: "not_member" };
    const root = await rootTask(tx, channel, from.id);
    if (await repliesForRequest(tx, channel, root.requestMessageId) >= CHANNEL_REPLY_LIMIT) return { status: "limit" };
    const message = await writeChannelMessage(tx, channel, { kind: "bot", userId: input.userId, botId: from.recipientBotId }, input.text, { replyToMessageId: target.id, attachments: input.attachments });
    if (!message) return { status: "not_member" };
    const [task] = await createChannelTasks(tx, channel, message, [target.authorBotId], {
      operationId: input.operationId, rootInitiator: from.rootInitiator, kind: "reply", parentTaskId: logicalTask(from), requestedByBotId: from.recipientBotId,
    });
    return { status: "created", task: task!, recipientName: nameOf(target.authorBotId) };
  });
}

/**
 * A continuation turn that gave more parts or replies, and saw them all answered before it ended: the
 * answers came while it still ran (so they did not start another turn), and the member continues now.
 */
export async function continueAfterLateParts(tx: DbTransaction, channel: Channel, task: ChannelTaskRow): Promise<void> {
  if (task.kind !== "continuation") return;
  const [latest] = await tx.select().from(channelTasks).where(and(
    eq(channelTasks.userId, channel.userId), eq(channelTasks.parentTaskId, task.parentTaskId!), ne(channelTasks.kind, "continuation"),
    gt(channelTasks.createdAt, task.createdAt),
  )).orderBy(desc(channelTasks.createdAt)).limit(1);
  if (!latest || !settles(latest)) return;
  const [answer] = latest.resultMessageId ? await tx.select().from(channelMessages).where(eq(channelMessages.id, latest.resultMessageId)) : [];
  await continueAfterSubtasks(tx, channel, latest, answer);
}

/** A part settles when it completed; a reply also when it failed. Stopped work waits for the person. */
export function settles(task: Pick<ChannelTaskRow, "kind" | "status">): boolean {
  return task.status === "completed" || (task.kind === "reply" && task.status === "failed");
}

export type TransferChannelTaskOutcome =
  | { status: "transferred" | "replayed"; messageId: string; recipientName: string }
  | { status: "not_running" | "reply_turn" | "continuation" | "result_posted" | "already_transferred" | "waiting" | "channel_archived" | "self"
    | "not_member" | "already_asked" | "bad_dependency" | "bad_source" | "bad_resources" }
  | { status: "paused"; runs: { threadId: string; runId: string }[] };

/**
 * channel_transfer: the member hands its whole task to another member. The task keeps its
 * id, so its giver and dependents still wait for it; when this run ends it goes to the recipient with
 * the transfer message as its request, and its answer reports where the task reported. Counts against
 * the root's assignment limit.
 */
export async function transferChannelTask(db: Db, input: {
  userId: string; taskId: string; runId: string; recipientBotId: string; text: string; expectedResult: string; operationId: string;
  sourceMessageIds: readonly string[]; dependsOn?: readonly string[]; resources?: readonly string[];
} & ChannelFiles): Promise<TransferChannelTaskOutcome> {
  return db.transaction(async (tx) => {
    const [located] = await tx.select({ channelId: channelTasks.channelId }).from(channelTasks).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.id, input.taskId)));
    const channel = located && await lockChannel(tx, input.userId, located.channelId);
    const [from] = channel ? await tx.select().from(channelTasks).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.id, input.taskId))).for("update") : [];
    if (!channel || !from || from.status !== "admitted" || from.runId !== input.runId) return { status: "not_running" };
    const eligible = await eligibleMembers(tx, channel);
    const recipient = eligible.find((member) => member.botId === input.recipientBotId);
    if (from.pendingTransfer?.operationId === input.operationId) return { status: "replayed", messageId: from.pendingTransfer.messageId, recipientName: recipient?.name ?? "a former member" };
    if (from.kind === "reply") return { status: "reply_turn" };
    // A continuation combines the answers to the parts this member gave: it finishes the task itself.
    if (from.kind === "continuation") return { status: "continuation" };
    if (from.resultMessageId) return { status: "result_posted" };
    if (from.pendingTransfer) return { status: "already_transferred" };
    if (input.lease && !(await hasRunLease(tx, input.lease, { allowStop: false }))) return { status: "not_running" };
    if (channel.archivedAt) return { status: "channel_archived" };
    if (input.recipientBotId === from.recipientBotId) return { status: "self" };
    if (!recipient || !eligible.some((member) => member.botId === from.recipientBotId)) return { status: "not_member" };
    if ((await unsettledChildren(tx, channel, from)).length > 0) return { status: "waiting" };
    const [taken] = await tx.select({ id: channelTasks.id }).from(channelTasks).where(and(
      eq(channelTasks.userId, input.userId), eq(channelTasks.channelId, channel.id), eq(channelTasks.operationId, from.operationId), eq(channelTasks.recipientBotId, recipient.botId),
    ));
    if (taken) return { status: "already_asked" };
    const root = await rootTask(tx, channel, from.id);
    if (root.assignmentCount >= CHANNEL_ASSIGNMENT_LIMIT) return { status: "paused", runs: await pauseTree(tx, channel, root) };
    const added = [...new Set((input.dependsOn ?? []).map((id) => id.toLowerCase()))];
    if (!validAssignmentDependencies(await assignmentTree(tx, channel, from.id), from.id, from.id, added)) return { status: "bad_dependency" };
    const resources = ChannelTaskResourcesSchema.safeParse(input.resources ?? []);
    if (!resources.success) return { status: "bad_resources" };
    if (input.sourceMessageIds.length === 0 || input.sourceMessageIds.length > 20) return { status: "bad_source" };
    const sources = [...new Set(input.sourceMessageIds.map((id) => id.toLowerCase()))];
    const visible = await tx.select({ id: channelMessages.id }).from(channelMessages).where(and(
      eq(channelMessages.userId, input.userId), eq(channelMessages.channelId, channel.id), eq(channelMessages.kind, "message"), gt(channelMessages.seq, channel.resetSeq), inArray(channelMessages.id, sources),
    ));
    if (visible.length !== sources.length) return { status: "bad_source" };
    const message = await writeChannelMessage(tx, channel, { kind: "bot", userId: input.userId, botId: from.recipientBotId },
      `${mentionTag(recipient.name, recipient.botId)} ${input.text}\n\nExpected result: ${input.expectedResult}`, { replyToMessageId: sources[0]!, sourceMessageIds: sources, attachments: input.attachments });
    if (!message) return { status: "not_member" };
    await tx.update(channelTasks).set({
      pendingTransfer: { botId: recipient.botId, messageId: message.id, dependsOn: [...new Set([...from.dependsOn, ...added])], resources: resources.data, operationId: input.operationId },
      updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.id, from.id)));
    await countAssignment(tx, root);
    await publishChannelChange(tx, channel);
    return { status: "transferred", messageId: message.id, recipientName: recipient.name };
  });
}

/**
 * The run that transferred its task ended: the task goes to the recipient, queued, with the transfer
 * message as its request. A recipient that left by then leaves the task discarded. The caller holds
 * the channel lock.
 */
export async function applyChannelTransfer(tx: DbTransaction, channel: Channel, task: ChannelTaskRow): Promise<void> {
  const transfer = task.pendingTransfer!;
  const [message] = await tx.select().from(channelMessages).where(and(eq(channelMessages.userId, channel.userId), eq(channelMessages.id, transfer.messageId)));
  const reachable = message && (await eligibleMembers(tx, channel)).some((member) => member.botId === transfer.botId) && !channel.archivedAt;
  const key = and(eq(channelTasks.userId, channel.userId), eq(channelTasks.id, task.id));
  if (!reachable) {
    await tx.update(channelTasks).set({
      status: "discarded", discardReason: channel.archivedAt ? "channel_archived" : "recipient_unavailable", executionThreadId: null, runId: null,
      pendingTransfer: null, updatedAt: sql`clock_timestamp()`,
    }).where(key);
    return;
  }
  await tx.update(channelTasks).set({
    status: "queued", recipientBotId: transfer.botId, requestMessageId: message.id, requestSeq: message.seq, requestedByBotId: task.recipientBotId,
    executionThreadId: null, runId: null, resultMessageId: null, discardReason: null, settledAt: null, resourceWaitStartedAt: null,
    dependsOn: transfer.dependsOn, resources: transfer.resources, pendingTransfer: null, updatedAt: sql`clock_timestamp()`,
  }).where(key);
  await stageBackgroundJob(tx, { job: { name: "channel.task", payload: { userId: channel.userId, taskId: task.id } }, availableAt: new Date() });
}

export type CancelOwnedWorkOutcome =
  | { status: "cancelled"; taskIds: string[]; runs: { threadId: string; runId: string }[] }
  | { status: "not_running" | "reply_turn" | "not_person_root" | "not_found" | "ended" | "not_owner" | "own_run" | "dependent_run" | "channel_archived" };

/**
 * channel_cancel: when a person asks, a member cancels other work it owns, a root task it
 * answers and everything open under it. Queued work is discarded and running work is stopped; none
 * of it waits for the person, and the group gets an activity line. Only in a task a person started,
 * never on the member's current work, and not when open work of another root depends on it.
 */
export async function cancelOwnedChannelWork(db: Db, input: { userId: string; taskId: string; runId: string; targetTaskId: string }): Promise<CancelOwnedWorkOutcome> {
  return db.transaction(async (tx) => {
    const [located] = await tx.select({ channelId: channelTasks.channelId }).from(channelTasks).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.id, input.taskId)));
    const channel = located && await lockChannel(tx, input.userId, located.channelId);
    const [from] = channel ? await tx.select().from(channelTasks).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.id, input.taskId))) : [];
    if (!channel || !from || from.status !== "admitted" || from.runId !== input.runId) return { status: "not_running" };
    if (from.kind === "reply") return { status: "reply_turn" };
    if (from.rootInitiator !== "person") return { status: "not_person_root" };
    if (channel.archivedAt) return { status: "channel_archived" };
    const all = await tx.select().from(channelTasks).where(and(eq(channelTasks.userId, input.userId), eq(channelTasks.channelId, channel.id)));
    const byId = new Map(all.map((task) => [task.id, task]));
    const rootOf = (id: string) => {
      let task = byId.get(id);
      while (task?.parentTaskId) task = byId.get(task.parentTaskId);
      return task;
    };
    const root = rootOf(input.targetTaskId.toLowerCase());
    if (!root) return { status: "not_found" };
    const tree = new Set([root.id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const task of all) if (task.parentTaskId && tree.has(task.parentTaskId) && !tree.has(task.id)) { tree.add(task.id); grew = true; }
    }
    const live = (task: ChannelTaskRow) => task.status === "queued" || task.status === "admitted" || task.status === "paused";
    const open = all.filter((task) => tree.has(task.id) && live(task));
    if (open.length === 0) return { status: "ended" };
    if (root.recipientBotId !== from.recipientBotId) return { status: "not_owner" };
    if (rootOf(from.id)?.id === root.id) return { status: "own_run" };
    if (all.some((task) => !tree.has(task.id) && live(task) && task.dependsOn.some((id) => tree.has(id)))) return { status: "dependent_run" };
    const waiting = open.filter((task) => task.status !== "admitted").map((task) => task.id);
    const running = open.filter((task) => task.status === "admitted");
    if (waiting.length > 0) {
      await tx.update(channelTasks).set({
        status: "discarded", discardReason: "stopped", executionThreadId: null, runId: null, resourceWaitStartedAt: null, pendingTransfer: null,
        settledAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(channelTasks.userId, input.userId), inArray(channelTasks.id, waiting)));
    }
    if (running.length > 0) {
      // Settled now: when their runs end cancelled, they do not wait above the composer.
      await tx.update(channelTasks).set({ settledAt: sql`clock_timestamp()`, pendingTransfer: null, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(channelTasks.userId, input.userId), inArray(channelTasks.id, running.map((task) => task.id))));
    }
    for (const id of waiting) await wakeDependents(tx, channel, id);
    const [request] = await tx.select({ text: channelMessages.text }).from(channelMessages).where(eq(channelMessages.id, root.requestMessageId));
    const [person] = await tx.select({ name: users.name }).from(users).where(eq(users.id, input.userId));
    const line = [...(plainMentionText(request?.text ?? "").trim().split("\n", 1)[0]?.trim() ?? "")];
    const quoted = line.length > 80 ? `${line.slice(0, 79).join("")}…` : line.join("");
    await writeChannelMessage(tx, channel, { kind: "bot", userId: input.userId, botId: from.recipientBotId },
      `Cancelled "${quoted}" at the request of ${person?.name ?? "the owner"}.`, { kind: "activity", replyToMessageId: root.requestMessageId });
    await publishChannelChange(tx, channel);
    return { status: "cancelled", taskIds: open.map((task) => task.id), runs: running.map((task) => ({ threadId: task.executionThreadId!, runId: task.runId! })) };
  });
}

export type StopChannelTaskResult =
  | { status: "stopped"; runs: { threadId: string; runId: string }[] }
  | { status: "not_found" | "ended" };

/**
 * A person stops a task and the work under it: queued tasks are discarded as
 * `stopped`; each admitted run is returned for the caller to stop through the run's own Stop, which
 * ends it `cancelled` and posts that once. "continue" in the channel starts the work again.
 */
export async function stopChannelTask(db: Db, scope: { userId: string; channelId: string; taskId: string }): Promise<StopChannelTaskResult> {
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, scope.userId, scope.channelId);
    if (!channel) return { status: "not_found" };
    const all = await tx.select().from(channelTasks).where(and(eq(channelTasks.userId, scope.userId), eq(channelTasks.channelId, channel.id)))
      .orderBy(asc(channelTasks.createdAt));
    const root = all.find((task) => task.id === scope.taskId);
    if (!root) return { status: "not_found" };
    const under = new Set([root.id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const task of all) if (task.parentTaskId && under.has(task.parentTaskId) && !under.has(task.id)) { under.add(task.id); grew = true; }
    }
    const open = all.filter((task) => under.has(task.id) && (CHANNEL_TASK_OPEN_STATUSES as readonly string[]).includes(task.status));
    if (open.length === 0) return { status: "ended" };
    const queued = open.filter((task) => task.status === "queued").map((task) => task.id);
    if (queued.length > 0) {
      await tx.update(channelTasks).set({ status: "discarded", discardReason: "stopped", resourceWaitStartedAt: null, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(channelTasks.userId, scope.userId), inArray(channelTasks.id, queued)));
      for (const id of queued) await wakeDependents(tx, channel, id);
    }
    await publishChannelChange(tx, channel);
    return { status: "stopped", runs: open.filter((task) => task.status === "admitted").map((task) => ({ threadId: task.executionThreadId!, runId: task.runId! })) };
  });
}

/** The status and start of each of these runs of the user, by run id (runs of other users are left out). */
export async function runStates(db: Db | DbTransaction, userId: string, scopes: readonly { threadId: string; runId: string }[]): Promise<Map<string, { status: string; createdAt: Date }>> {
  if (scopes.length === 0) return new Map();
  const rows = await db.select({ id: runs.id, status: runs.status, createdAt: runs.createdAt }).from(runs).innerJoin(threads, eq(threads.id, runs.threadId))
    .where(and(eq(threads.userId, userId), inArray(runs.id, scopes.map((scope) => scope.runId)), inArray(runs.threadId, scopes.map((scope) => scope.threadId))));
  return new Map(rows.map(({ id, status, createdAt }) => [id, { status, createdAt }]));
}

/**
 * Work that stopped and waits for the person: a task a person
 * stopped, one whose run failed, or one paused at the assignment limit, that nobody has continued,
 * reassigned or cancelled since. A
 * subtask waits here too, and the member that gave it waits for it. Nothing waits in an archived
 * channel. Undefined when the channel is not the owner's.
 */
const stoppedWork = or(inArray(channelTasks.status, ["failed", "cancelled", "paused"]), and(eq(channelTasks.status, "discarded"), eq(channelTasks.discardReason, "stopped")));
function waitingStopped(userId: string, channelId: string) {
  return and(
    eq(channelTasks.userId, userId), eq(channelTasks.channelId, channelId), stoppedWork, isNull(channelTasks.settledAt),
    // A result the bot could no longer post is not work it can pick up again.
    or(isNull(channelTasks.discardReason), ne(channelTasks.discardReason, "result_unwritable")),
    // A failed reply is answered: the member that replied continues without it.
    not(and(eq(channelTasks.kind, "reply"), eq(channelTasks.status, "failed"))!),
  );
}

export async function listStoppedChannelTasks(db: Db, scope: { userId: string; channelId: string; limit: number }): Promise<{ tasks: ChannelTaskWithRequest[]; more: boolean } | undefined> {
  const [channel] = await db.select({ id: channels.id, archivedAt: channels.archivedAt }).from(channels).where(and(eq(channels.userId, scope.userId), eq(channels.id, scope.channelId)));
  if (!channel) return undefined;
  if (channel.archivedAt) return { tasks: [], more: false };
  const rows = await db.select({ task: channelTasks, request: channelMessages }).from(channelTasks).innerJoin(channelMessages, and(
    eq(channelMessages.id, channelTasks.requestMessageId), eq(channelMessages.channelId, channelTasks.channelId), eq(channelMessages.userId, channelTasks.userId),
  )).where(waitingStopped(scope.userId, channel.id)).orderBy(asc(channelTasks.updatedAt), asc(channelTasks.id)).limit(scope.limit + 1);
  return { tasks: rows.slice(0, scope.limit).map(({ task, request }) => ({ ...task, request })), more: rows.length > scope.limit };
}

export type StoppedTaskRefusal = { status: "not_found" | "not_stopped" | "not_member" | "already_asked" | "channel_archived" };
export type ResumeChannelTaskResult = { status: "resumed"; task: ChannelTaskWithRequest } | StoppedTaskRefusal;
export type CancelStoppedTaskResult = { status: "cancelled"; task: ChannelTaskWithRequest } | StoppedTaskRefusal;

/**
 * The person picks stopped work up again: the same task goes back
 * to the queue, for the bot that had it or for another member, and runs in that bot's execution
 * chat, which keeps what it did before. Its answer replies to the same request. A task that is no
 * longer stopped (picked up twice) is refused, so one press starts one run.
 */
export async function resumeChannelTask(db: Db, scope: { userId: string; channelId: string; taskId: string; recipientBotId: string | null }): Promise<ResumeChannelTaskResult> {
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, scope.userId, scope.channelId);
    if (!channel) return { status: "not_found" };
    const [task] = await tx.select().from(channelTasks).where(and(eq(channelTasks.userId, scope.userId), eq(channelTasks.channelId, channel.id), eq(channelTasks.id, scope.taskId))).for("update");
    if (!task) return { status: "not_found" };
    if (channel.archivedAt) return { status: "channel_archived" };
    const [waiting] = await tx.select({ id: channelTasks.id }).from(channelTasks).where(and(waitingStopped(scope.userId, channel.id), eq(channelTasks.id, task.id)));
    if (!waiting) return { status: "not_stopped" };
    const recipient = scope.recipientBotId ?? task.recipientBotId;
    if (!(await eligibleMembers(tx, channel)).some((member) => member.botId === recipient)) return { status: "not_member" };
    if (recipient !== task.recipientBotId) {
      // One send asks each bot once: a bot the same send already asked answers there.
      const [taken] = await tx.select({ id: channelTasks.id }).from(channelTasks).where(and(
        eq(channelTasks.userId, scope.userId), eq(channelTasks.channelId, channel.id), eq(channelTasks.operationId, task.operationId), eq(channelTasks.recipientBotId, recipient),
      ));
      if (taken) return { status: "already_asked" };
    }
    const [resumed] = await tx.update(channelTasks).set({
      recipientBotId: recipient, status: "queued", discardReason: null, executionThreadId: null, runId: null, resultMessageId: null,
      // Open again; should it stop again, it waits for the person again.
      settledAt: null, updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(channelTasks.userId, scope.userId), eq(channelTasks.id, task.id))).returning();
    await stageBackgroundJob(tx, { job: { name: "channel.task", payload: { userId: scope.userId, taskId: task.id } }, availableAt: new Date() });
    if (task.status === "paused") await resumePausedTree(tx, channel, task.id);
    await publishChannelChange(tx, channel);
    const [request] = await tx.select().from(channelMessages).where(eq(channelMessages.id, task.requestMessageId));
    return { status: "resumed", task: { ...resumed!, request: request! } };
  });
}

/**
 * Continue or Reassign on work paused at the assignment limit: the rest of its tree's paused
 * work is queued again too, and the root's counter starts over.
 */
async function resumePausedTree(tx: DbTransaction, channel: Channel, taskId: string): Promise<void> {
  const root = await rootTask(tx, channel, taskId);
  const ids = (await assignmentTree(tx, channel, root.id)).map((row) => row.id).filter((id) => id !== taskId);
  const requeued = ids.length === 0 ? [] : await tx.update(channelTasks).set({
    status: "queued", discardReason: null, executionThreadId: null, runId: null, resultMessageId: null, settledAt: null, updatedAt: sql`clock_timestamp()`,
  }).where(and(eq(channelTasks.userId, channel.userId), inArray(channelTasks.id, ids), eq(channelTasks.status, "paused"))).returning({ id: channelTasks.id });
  for (const { id } of requeued) await stageBackgroundJob(tx, { job: { name: "channel.task", payload: { userId: channel.userId, taskId: id } }, availableAt: new Date() });
  await tx.update(channelTasks).set({ assignmentCount: 0 }).where(and(eq(channelTasks.userId, channel.userId), eq(channelTasks.id, root.id)));
}

/** Cancel on paused work drops all its tree's paused work: none of it runs or waits any more. */
async function dropPausedTree(tx: DbTransaction, channel: Channel, task: ChannelTaskRow): Promise<ChannelTaskRow[]> {
  const ids = (await assignmentTree(tx, channel, task.id)).map((row) => row.id);
  const dropped = await tx.update(channelTasks).set({
    status: "discarded", discardReason: "stopped", executionThreadId: null, runId: null, settledAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
  }).where(and(eq(channelTasks.userId, channel.userId), inArray(channelTasks.id, ids), eq(channelTasks.status, "paused"), isNull(channelTasks.settledAt))).returning();
  for (const row of dropped) await wakeDependents(tx, channel, row.id);
  // Turns still stopping end cancelled and dealt with, instead of pausing again.
  await tx.update(channelTasks).set({ settledAt: sql`clock_timestamp()` })
    .where(and(eq(channelTasks.userId, channel.userId), inArray(channelTasks.id, ids), eq(channelTasks.status, "admitted")));
  return dropped.filter((row) => row.id === task.id);
}

/** The person drops stopped work: the task keeps how it ended and leaves the list. */
export async function cancelStoppedChannelTask(db: Db, scope: { userId: string; channelId: string; taskId: string }): Promise<CancelStoppedTaskResult> {
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, scope.userId, scope.channelId);
    if (!channel) return { status: "not_found" };
    const [task] = await tx.select().from(channelTasks).where(and(eq(channelTasks.userId, scope.userId), eq(channelTasks.channelId, channel.id), eq(channelTasks.id, scope.taskId)));
    if (!task) return { status: "not_found" };
    const [settled] = task.status === "paused"
      ? await dropPausedTree(tx, channel, task)
      : await tx.update(channelTasks).set({ settledAt: sql`clock_timestamp()` })
        .where(and(waitingStopped(scope.userId, channel.id), eq(channelTasks.id, task.id))).returning();
    if (!settled) return { status: "not_stopped" };
    await publishChannelChange(tx, channel);
    const [request] = await tx.select().from(channelMessages).where(eq(channelMessages.id, task.requestMessageId));
    return { status: "cancelled", task: { ...settled, request: request! } };
  });
}

export interface ChannelWaitingRow {
  interruptId: string; kind: "approval_required" | "hand_off" | "question"; taskId: string; botId: string; threadId: string;
  question?: InterruptQuestions;
  confirmBlock?: ConfirmBlock;
  tool: string; arguments: string | null; handOffReason: string | null; runPending: number; live: boolean; createdAt: Date;
  skillPreview?: SkillApprovalPreview;
}

/**
 * Lists pending, unexpired approvals, hand-offs and questions for admitted channel tasks.
 * The tool name and arguments come from the stored assistant message.
 * runPending counts the run's pending interrupts, which are answered together. Undefined when the
 * channel is not the owner's.
 */
export async function listChannelWaiting(db: Db, scope: { userId: string; channelId: string }): Promise<ChannelWaitingRow[] | undefined> {
  const [channel] = await db.select({ id: channels.id }).from(channels).where(and(eq(channels.userId, scope.userId), eq(channels.id, scope.channelId)));
  if (!channel) return undefined;
  const rows = await db.select({
    interrupt: runInterrupts, taskId: channelTasks.id, tool: externalEffects.tool, content: messages.content,
    live: sql<boolean>`${runs.status} = 'running'`,
    runPending: sql<number>`(select count(*)::int from ${runInterrupts} other where other.thread_id = ${runInterrupts.threadId} and other.run_id = ${runInterrupts.runId} and other.user_id = ${scope.userId} and other.status = 'pending' and other.expires_at > now())`,
  }).from(channelTasks)
    .innerJoin(runInterrupts, and(eq(runInterrupts.userId, channelTasks.userId), eq(runInterrupts.threadId, channelTasks.executionThreadId), eq(runInterrupts.runId, channelTasks.runId)))
    .innerJoin(runs, and(eq(runs.threadId, runInterrupts.threadId), eq(runs.id, runInterrupts.runId)))
    .leftJoin(externalEffects, and(eq(externalEffects.id, runInterrupts.effectId), eq(externalEffects.userId, scope.userId)))
    .leftJoin(messages, and(eq(messages.threadId, runInterrupts.threadId), eq(messages.id, runInterrupts.anchorMessageId)))
    .where(and(
      eq(channelTasks.userId, scope.userId), eq(channelTasks.channelId, channel.id), eq(channelTasks.status, "admitted"),
      or(
        and(inArray(runInterrupts.kind, ["approval_required", "hand_off"]), isNotNull(externalEffects.id)),
        and(eq(runInterrupts.kind, "question"), or(isNotNull(runInterrupts.question), isNotNull(runInterrupts.confirmBlock)),
          eq(runs.status, "running"), isNull(runs.stopRequestedAt)),
      ),
      eq(runInterrupts.status, "pending"), gt(runInterrupts.expiresAt, sql`now()`),
    )).orderBy(asc(runInterrupts.createdAt), asc(runInterrupts.id));
  return rows.map(({ interrupt, taskId, tool, content, runPending, live }) => {
    const calls = (content as { toolCalls?: unknown } | null)?.toolCalls;
    const call = Array.isArray(calls) ? calls.find((entry) => entry && typeof entry === "object" && (entry as { id?: unknown }).id === interrupt.toolCallId) as { function?: { name?: unknown; arguments?: unknown } } | undefined : undefined;
    const fn = call?.function;
    const args = !interrupt.question && !interrupt.confirmBlock && !interrupt.skillPreview && typeof fn?.arguments === "string"
      ? storedCallTarget({ name: typeof fn.name === "string" ? fn.name : "", arguments: fn.arguments }).arguments : null;
    return {
      interruptId: interrupt.id, kind: interrupt.kind as ChannelWaitingRow["kind"], taskId, botId: interrupt.botId, threadId: interrupt.threadId,
      ...(interrupt.question ? { question: interrupt.question } : {}),
      ...(interrupt.confirmBlock ? { confirmBlock: interrupt.confirmBlock } : {}),
      ...(interrupt.skillPreview ? { skillPreview: interrupt.skillPreview } : {}),
      tool: interrupt.originalToolName ?? tool ?? (interrupt.confirmBlock ? ASK_UI_TOOL : ASK_USER_TOOL),
      arguments: args,
      handOffReason: interrupt.handOffReason, runPending, live, createdAt: interrupt.createdAt,
    };
  });
}

/** The queued tasks that waited for this one: each is offered to its bot again now that it ended. The caller holds the channel lock. */
export async function wakeDependents(tx: DbTransaction, channel: Pick<Channel, "id" | "userId">, taskId: string): Promise<void> {
  const waiting = await tx.select({ id: channelTasks.id }).from(channelTasks).where(and(
    eq(channelTasks.userId, channel.userId), eq(channelTasks.channelId, channel.id),
    eq(channelTasks.status, "queued"), sql`${channelTasks.dependsOn} @> array[${taskId}]::uuid[]`,
  ));
  for (const task of waiting) await stageBackgroundJob(tx, { job: { name: "channel.task", payload: { userId: channel.userId, taskId: task.id } }, availableAt: new Date() });
}

/** Whether a task still waits for one of the tasks it depends on. */
export async function waitsForDependency(tx: DbTransaction, task: Pick<ChannelTaskRow, "userId" | "channelId" | "dependsOn">): Promise<boolean> {
  if (task.dependsOn.length === 0) return false;
  const [open] = await tx.select({ id: channelTasks.id }).from(channelTasks).where(and(
    eq(channelTasks.userId, task.userId), eq(channelTasks.channelId, task.channelId),
    inArray(channelTasks.id, task.dependsOn), inArray(channelTasks.status, [...CHANNEL_TASK_OPEN_STATUSES]),
  )).limit(1);
  return open !== undefined;
}
