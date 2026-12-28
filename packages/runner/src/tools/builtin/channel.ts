import { copyAttachmentToComputer, type AttachmentStorage } from "../../services/attachment-delivery.ts";
import { collectAttachments } from "./message-attachments.ts";
import { z } from "zod";
import { CHANNEL_ASSIGNMENT_LIMIT, CHANNEL_FETCH_FILE_TOOL, ChannelFetchFileInputSchema, CHANNEL_HISTORY_TOOL, CHANNEL_ASSIGN_TOOL, CHANNEL_REPLY_LIMIT, CHANNEL_REPLY_TOOL, CHANNEL_RESULT_TOOL, CHANNEL_CANCEL_TOOL, CHANNEL_TRANSFER_TOOL, ChannelAssignInputSchema, ChannelCancelInputSchema, ChannelReplyInputSchema, ChannelResultInputSchema, ChannelToolHistoryInputSchema, LIST_CHANNELS_TOOL, ListChannelsInputSchema, SEND_TO_CHANNEL_TOOL, SendToChannelInputSchema } from "@ownbot/contracts";
import { checkChannelHandoff, getAccessibleBot, getArtifact, listChannelMessages, assignChannelSubtask, cancelOwnedChannelWork, channelTaskByOperation, currentChannelTask, getChannelForUser, postChannelResult, replyInChannel, requestRunStop, transferChannelTask, handoffToChannel, listChannelsForBot, readChannelHandoffReceipt } from "@ownbot/db";
import { readChannelToolHistory } from "../../services/channel-history.ts";
import { defineTool } from "../define-tool.ts";
import { ToolRefusedError } from "../types.ts";
import type { ToolContext } from "../types.ts";

/** Derive the channel and member from the task held by this run. */
async function runningTask(context: ToolContext) {
  const task = await currentChannelTask(context.db, { userId: context.userId, threadId: context.threadId, runId: context.runId });
  if (!task || task.recipientBotId !== context.botId) throw new ToolRefusedError("Use this tool during your active group assignment.");
  const channel = await getChannelForUser(context.db, { userId: context.userId, channelId: task.channelId });
  if (!channel?.members.some(({ botId }) => botId === context.botId)) throw new ToolRefusedError("Your group membership is no longer active.");
  return task;
}

const REPLY_TURN = "Answer the member briefly in your regular response and end this reply turn.";
const RESULT_POSTED = "Your result is in the group. End this turn without posting it again.";
const TRANSFERRED = "The recipient takes over when this turn ends. Close the turn without submitting a result.";

async function stopRuns(context: ToolContext, runs: readonly { threadId: string; runId: string }[]) {
  for (const run of runs) await requestRunStop(context.db, { userId: context.userId, ...run });
}

async function pauseAtLimit(context: ToolContext, runs: readonly { threadId: string; runId: string }[]): Promise<never> {
  await stopRuns(context, runs);
  throw new ToolRefusedError(`This request reached its ${CHANNEL_ASSIGNMENT_LIMIT}-assignment budget and the outstanding work has been paused. Ask the person to continue or reassign it in the group.`);
}

export const channelHistory = defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_HISTORY_TOOL,
  description: "Read shared messages and their tasks in chronological order. Use olderBefore as beforeSequence for earlier messages, or read one message by ID and follow nextOffset for the remaining text.",
  inputSchema: ChannelToolHistoryInputSchema,
  intent: "read",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute(args, permit, context) {
    const task = await runningTask(context);
    context.signal.throwIfAborted();
    context.redeem(permit);
    const page = await readChannelToolHistory(context.db, { kind: "bot", userId: context.userId, botId: task.recipientBotId }, task.channelId, args);
    if (!page) throw new ToolRefusedError("The requested group history is unavailable. Check the message ID or read the latest page.");
    return page;
  },
});

export const createChannelFetchFile = (storage: AttachmentStorage) => defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_FETCH_FILE_TOOL,
  description: "Copy a file from a readable group message to your computer. Use the message and artifact IDs from channel_history.",
  inputSchema: ChannelFetchFileInputSchema,
  intent: "write",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute({ messageId, artifactId }, permit, context) {
    const unavailable = () => new ToolRefusedError("The requested group file is unavailable.");
    const task = await currentChannelTask(context.db, context);
    if (!task || task.recipientBotId !== context.botId) throw unavailable();
    const page = await listChannelMessages(context.db, {
      actor: { kind: "bot", userId: context.userId, botId: context.botId },
      channelId: task.channelId, messageId: messageId.toLowerCase(), limit: 1, visibleOnly: true,
    });
    const attachment = page?.messages[0]?.attachments?.find((file) => file.artifactId === artifactId.toLowerCase());
    if (!attachment) throw unavailable();
    const artifact = await getArtifact(context.db, context.userId, attachment.artifactId);
    if (!artifact || artifact.name !== attachment.name || artifact.sizeBytes !== attachment.sizeBytes) throw unavailable();
    const bot = await getAccessibleBot(context.db, context);
    if (!bot || bot.runtimeKind === "agui_remote" || !storage.sandbox || !storage.store) {
      throw new ToolRefusedError("This bot has no computer available for group files.");
    }
    context.signal.throwIfAborted();
    context.redeem(permit);
    return { path: await copyAttachmentToComputer(storage, context, artifact, permit, context.signal, { runLease: context.effect?.lease }) };
  },
});

export const createChannelAssign = (storage?: AttachmentStorage) => defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_ASSIGN_TOOL,
  description: "Give another group member a specific part of your current work while keeping responsibility for the whole request. Include the deliverable and shared source message IDs, with the reply target first. Supply same-tree dependencies if needed. End the turn while the part runs and integrate its result when you resume.",
  guidance: ["Share workspace files with paths. Each member has a separate computer."],
  inputSchema: ChannelAssignInputSchema,
  legacyApprovedInputSchema: ChannelAssignInputSchema.omit({ recipientAgentId: true, task: true, sourceMessageIds: true, paths: true }).extend({
    recipientBotId: ChannelAssignInputSchema.shape.recipientAgentId,
    text: ChannelAssignInputSchema.shape.task,
  }).transform(({ recipientBotId, text, ...args }) => ({ ...args, recipientAgentId: recipientBotId, task: text, sourceMessageIds: [] })),
  intent: "write",
  describe: (args, context) => ({ threadId: context.threadId, recipientBotId: args.recipientAgentId.toLowerCase() }),
  async recoverCommitted(context, effect) {
    const task = await channelTaskByOperation(context.db, { userId: context.userId, operationId: `subtask:${effect.id}` });
    return task ? { taskId: task.id, recipientBotId: task.recipientBotId, status: task.status } : undefined;
  },
  async execute({ recipientAgentId, task: text, expectedResult, sourceMessageIds, dependencies, resources, paths }, permit, context) {
    const { effect } = context;
    if (!effect) throw new ToolRefusedError("This call has no recorded effect.");
    const task = await runningTask(context);
    context.signal.throwIfAborted();
    context.redeem(permit);
    const attachments = await collectAttachments(paths, task.channelId, permit, context, storage);
    const result = await assignChannelSubtask(context.db, {
      userId: context.userId, fromTaskId: task.id, fromRunId: context.runId, recipientBotId: recipientAgentId.toLowerCase(), text, operationId: `subtask:${effect.id}`,
      expectedResult, sourceMessageIds: sourceMessageIds.length ? sourceMessageIds : [task.requestMessageId],
      ...(dependencies ? { dependsOn: dependencies } : {}),
      ...(resources ? { resources } : {}),
      attachments, lease: effect.lease,
    });
    switch (result.status) {
      case "created": case "replayed": return { taskId: result.task.id, recipientBotId: result.task.recipientBotId, status: result.task.status };
      case "self": throw new ToolRefusedError("You cannot give work to yourself. Do this part yourself.");
      case "reply_turn": throw new ToolRefusedError(REPLY_TURN);
      case "paused": return pauseAtLimit(context, result.runs);
      case "channel_archived": throw new ToolRefusedError("The group is archived.");
      case "not_member": throw new ToolRefusedError("That bot cannot take work in this group.");
      case "bad_dependency": throw new ToolRefusedError("Use task IDs from this work tree that do not create a dependency cycle.");
      case "bad_source": throw new ToolRefusedError("A source message was not found in this group. Use shared message IDs from channel_history.");
      case "bad_resources": throw new ToolRefusedError("Give at most 64 resources using browser, host, none, or workspace:<absolute path>.");
      default: throw new ToolRefusedError("Your task is no longer running.");
    }
  },
});

export const channelAssign = createChannelAssign();

export const createChannelResult = (storage?: AttachmentStorage) => defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_RESULT_TOOL,
  description: "Publish your current assignment's final result in the group once. Wait for outstanding parts and replies before posting. Once accepted, close the turn without a second copy.",
  guidance: ["Share workspace files with paths. Each member has a separate computer."],
  inputSchema: ChannelResultInputSchema,
  intent: "write",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async recoverCommitted(context) {
    const task = await currentChannelTask(context.db, { userId: context.userId, threadId: context.threadId, runId: context.runId });
    return task?.resultMessageId ? { accepted: true, messageId: task.resultMessageId, instruction: RESULT_POSTED } : undefined;
  },
  async execute({ text, paths }, permit, context) {
    const task = await runningTask(context);
    context.signal.throwIfAborted();
    context.redeem(permit);
    const attachments = await collectAttachments(paths, task.channelId, permit, context, storage);
    const result = await postChannelResult(context.db, { userId: context.userId, taskId: task.id, runId: context.runId, text, attachments, lease: context.effect?.lease });
    switch (result.status) {
      case "posted": case "replayed": return { accepted: true, messageId: result.messageId, instruction: RESULT_POSTED };
      case "reply_turn": throw new ToolRefusedError(REPLY_TURN);
      case "too_many_files": throw new ToolRefusedError("A group result accepts up to ten files, including files already attached with attach_files.");
      case "waiting": throw new ToolRefusedError("An assigned part or requested answer is still open. End this turn and finish the result after the continuation arrives.");
      case "channel_archived": throw new ToolRefusedError("The group is archived.");
      case "not_member": throw new ToolRefusedError("You can no longer post in this group.");
      default: throw new ToolRefusedError("Your task is no longer running.");
    }
  },
});

export const channelResult = createChannelResult();

export const createChannelReply = (storage?: AttachmentStorage) => defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_REPLY_TOOL,
  description: `Ask another member a question tied to their shared message when its answer is needed to finish your task. Use a message ID from channel_history. They get one brief reply turn and you resume with the answer. Each request allows ${CHANNEL_REPLY_LIMIT} such replies.`,
  guidance: ["Share workspace files with paths. Each member has a separate computer."],
  inputSchema: ChannelReplyInputSchema,
  intent: "write",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async recoverCommitted(context, effect) {
    const reply = await channelTaskByOperation(context.db, { userId: context.userId, operationId: `reply:${effect.id}` });
    return reply ? { accepted: true, messageId: reply.requestMessageId, taskId: reply.id } : undefined;
  },
  async execute({ messageId, text, paths }, permit, context) {
    const { effect } = context;
    if (!effect) throw new ToolRefusedError("A recorded tool effect is required for this reply.");
    const task = await runningTask(context);
    context.signal.throwIfAborted();
    context.redeem(permit);
    const attachments = await collectAttachments(paths, task.channelId, permit, context, storage);
    const result = await replyInChannel(context.db, {
      userId: context.userId, taskId: task.id, runId: context.runId, messageId, text, operationId: `reply:${effect.id}`,
      attachments, lease: effect.lease,
    });
    switch (result.status) {
      case "created": case "replayed": return {
        accepted: true, messageId: result.task.requestMessageId, taskId: result.task.id,
        instruction: `End this turn. Your task resumes after ${result.recipientName} answers.`,
      };
      case "reply_turn": throw new ToolRefusedError(REPLY_TURN);
      case "result_posted": throw new ToolRefusedError("Your result is already in the group, so you cannot reply now. End your turn.");
      case "limit": throw new ToolRefusedError(`This request already has ${CHANNEL_REPLY_LIMIT} member replies. Finish the task with what you have.`);
      case "bad_target": throw new ToolRefusedError("Reply to a message another member wrote in this group. Use a message ID from channel_history.");
      case "own_message": throw new ToolRefusedError("That is your own message. Reply to a message of another member.");
      case "channel_archived": throw new ToolRefusedError("The group is archived.");
      case "not_member": throw new ToolRefusedError("That member cannot answer in this group now.");
      default: throw new ToolRefusedError("Your task is no longer running.");
    }
  },
});

export const channelReply = createChannelReply();

export const createChannelTransfer = (storage?: AttachmentStorage) => defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_TRANSFER_TOOL,
  description: "Hand off your entire current assignment to another member. Its task ID and obligations carry over. Supply the full brief, expected result and shared message IDs, with the reply target first. End your turn so the recipient can start.",
  guidance: ["Share workspace files with paths. Each member has a separate computer."],
  inputSchema: ChannelAssignInputSchema,
  intent: "write",
  describe: (args, context) => ({ threadId: context.threadId, recipientBotId: args.recipientAgentId.toLowerCase() }),
  async recoverCommitted(context, effect) {
    const task = await currentChannelTask(context.db, { userId: context.userId, threadId: context.threadId, runId: context.runId });
    const transfer = task?.pendingTransfer;
    return transfer?.operationId === `transfer:${effect.id}` ? { accepted: true, messageId: transfer.messageId, instruction: TRANSFERRED } : undefined;
  },
  async execute({ recipientAgentId, task: text, expectedResult, sourceMessageIds, dependencies, resources, paths }, permit, context) {
    const { effect } = context;
    if (!effect) throw new ToolRefusedError("This call has no recorded effect.");
    const task = await runningTask(context);
    context.signal.throwIfAborted();
    context.redeem(permit);
    const attachments = await collectAttachments(paths, task.channelId, permit, context, storage);
    const result = await transferChannelTask(context.db, {
      userId: context.userId, taskId: task.id, runId: context.runId, recipientBotId: recipientAgentId.toLowerCase(), text, expectedResult,
      operationId: `transfer:${effect.id}`, sourceMessageIds: sourceMessageIds.length ? sourceMessageIds : [task.requestMessageId],
      ...(dependencies ? { dependsOn: dependencies } : {}),
      ...(resources ? { resources } : {}),
      attachments, lease: effect.lease,
    });
    switch (result.status) {
      case "transferred": case "replayed": return { accepted: true, messageId: result.messageId, instruction: TRANSFERRED };
      case "reply_turn": throw new ToolRefusedError(REPLY_TURN);
      case "continuation": throw new ToolRefusedError("You gave parts of this task and now combine their answers: finish it yourself.");
      case "result_posted": throw new ToolRefusedError("Your result is already in the group. End your turn.");
      case "already_transferred": throw new ToolRefusedError("You already transferred this task. End your turn.");
      case "waiting": throw new ToolRefusedError("A part or reply you gave has not been answered yet. End your turn: you continue this task with its answer.");
      case "self": throw new ToolRefusedError("Choose another member.");
      case "already_asked": throw new ToolRefusedError("That member already answers this same request. Choose another member or do the task yourself.");
      case "paused": return pauseAtLimit(context, result.runs);
      case "channel_archived": throw new ToolRefusedError("The group is archived.");
      case "not_member": throw new ToolRefusedError("That bot cannot take work in this group.");
      case "bad_dependency": throw new ToolRefusedError("Use task IDs from this work tree that do not depend on this task.");
      case "bad_source": throw new ToolRefusedError("A source message was not found in this group. Use shared message IDs from channel_history.");
      case "bad_resources": throw new ToolRefusedError("Give at most 64 resources using browser, host, none, or workspace:<absolute path>.");
      default: throw new ToolRefusedError("Your task is no longer running.");
    }
  },
});

export const channelTransfer = createChannelTransfer();
export const channelCancel = defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_CANCEL_TOOL,
  description: "When the person requests it, stop a separate open group assignment you own and its outstanding parts. Use a shared task ID from channel_history. Messages already posted stay visible.",
  inputSchema: ChannelCancelInputSchema,
  intent: "write",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute({ taskId }, permit, context) {
    const task = await runningTask(context);
    if (task.kind === "reply") throw new ToolRefusedError(REPLY_TURN);
    if (task.rootInitiator !== "person") throw new ToolRefusedError("Cancellation is available in group work that a person started.");
    context.signal.throwIfAborted();
    context.redeem(permit);
    const result = await cancelOwnedChannelWork(context.db, { userId: context.userId, taskId: task.id, runId: context.runId, targetTaskId: taskId });
    switch (result.status) {
      case "cancelled":
        await stopRuns(context, result.runs);
        return { accepted: true, cancelledTaskIds: result.taskIds, instruction: "The other assignment has been cancelled. Continue with your current request." };
      case "reply_turn": throw new ToolRefusedError(REPLY_TURN);
      case "not_person_root": throw new ToolRefusedError("Cancellation is available in group work that a person started.");
      case "not_found": throw new ToolRefusedError("Choose an assignment visible in this group's history.");
      case "ended": throw new ToolRefusedError("That assignment has no open work left to cancel.");
      case "not_owner": throw new ToolRefusedError("The member responsible for that assignment needs to cancel it.");
      case "own_run": throw new ToolRefusedError("Choose a separate assignment. The person can stop this one from the group.");
      case "dependent_run": throw new ToolRefusedError("Another active assignment needs that work. Ask the person how to proceed.");
      case "channel_archived": throw new ToolRefusedError("Restore the group before changing its work.");
      default: throw new ToolRefusedError("Your group assignment has ended.");
    }
  },
});

export const listChannels = defineTool({
  surfaces: ["chat", "task", "routine", "group"],
  area: "bots", exposure: "deferred",
  name: LIST_CHANNELS_TOOL,
  description: "List the host's open groups with their lead, members, and a short instructions excerpt. Set archived to true to list archived groups.",
  inputSchema: ListChannelsInputSchema,
  intent: "read",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute({ archived = false }, _permit, context) {
    return { channels: await listChannelsForBot(context.db, { userId: context.userId, archived }) };
  },
});

export const createSendToChannel = (storage?: AttachmentStorage) => defineTool({
  surfaces: ["chat", "task", "routine", "group"],
  area: "bots", exposure: "deferred",
  name: SEND_TO_CHANNEL_TOOL,
  description: "Post a self-contained request to an open group from list_channels. Use recipientAgentIds to name members, or leave routing to the group lead. Optional paths are relative files in your computer, copied to each recipient. Follow the result in the group. Use channel_assign within a group task.",
  inputSchema: SendToChannelInputSchema,
  legacyApprovedInputSchema: z.union([
    SendToChannelInputSchema.extend({ paths: z.tuple([]) }).transform(({ paths: _paths, ...args }) => args),
    SendToChannelInputSchema.omit({ recipientAgentIds: true, paths: true }).extend({
      recipientBotIds: z.array(z.string().uuid()).max(10).optional(),
    }).transform(({ recipientBotIds, ...args }) => recipientBotIds === undefined ? args : { ...args, recipientAgentIds: recipientBotIds }),
  ]),
  intent: "write",
  describe: (args, context) => ({ threadId: context.threadId, channelId: args.channelId.toLowerCase() }),
  recoverCommitted(context, effect) {
    return readChannelHandoffReceipt(context.db, { userId: context.userId, operationId: `handoff:${effect.id}` });
  },
  async execute({ channelId, text, recipientAgentIds, paths }, permit, context) {
    const { effect } = context;
    if (!effect) throw new ToolRefusedError("This call has no recorded effect.");
    if (await currentChannelTask(context.db, { userId: context.userId, threadId: context.threadId, runId: context.runId })) {
      throw new ToolRefusedError("Inside a group task, use channel_assign.");
    }
    context.signal.throwIfAborted();
    context.redeem(permit);
    const handoff = {
      userId: context.userId, senderBotId: context.botId, channelId: channelId.toLowerCase(), text,
      recipientAgentIds: recipientAgentIds ?? [], operationId: `handoff:${effect.id}`,
      rootInitiator: context.initiator === "routine" ? "routine" as const : "bot" as const,
      lease: effect.lease,
    };
    const refusal = paths && await checkChannelHandoff(context.db, handoff);
    const result = refusal ? { status: refusal } as const : await handoffToChannel(context.db, {
      ...handoff,
      attachments: await collectAttachments(paths, handoff.channelId, permit, context, storage),
    });
    switch (result.status) {
      case "created": case "replayed":
        return { channelId, messageId: result.message.id, routing: result.routing, tasks: result.tasks.map((task) => ({ taskId: task.id, recipientBotId: task.recipientBotId })) };
      case "lead_required": throw new ToolRefusedError("This group has no lead: name the members who should answer.");
      case "channel_archived": throw new ToolRefusedError("The group is archived.");
      case "not_found": throw new ToolRefusedError("The group or recipient was not found.");
      default: throw new ToolRefusedError("This request was already sent with other content.");
    }
  },
});

export const sendToChannel = createSendToChannel();
