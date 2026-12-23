import { INTERRUPT_AGENT_TOOL, InterruptAgentInputSchema, LIST_BOT_PEERS_TOOL, ListAgentsInputSchema, QueueBotMessageSchema, SEND_BOT_MESSAGE_TOOL } from "@ownbot/contracts";
import { ensureLocalBotInbox, getRunForThreadUser, interruptBotWork, listLocalBotPeers, requestRunStop, queueBotDelivery, readBotDeliveryReceipt, sendRecipients } from "@ownbot/db";
import { defineTool } from "../define-tool.ts";
import { ToolRefusedError } from "../types.ts";
import type { AttachmentStorage } from "../../services/attachment-delivery.ts";
import { collectAttachments } from "./message-attachments.ts";

export const listAgents = defineTool({
  surfaces: ["chat", "task", "routine", "group"],
  area: "bots", exposure: "deferred",
  name: LIST_BOT_PEERS_TOOL,
  description: "List active teammates with their expertise and availability.",
  inputSchema: ListAgentsInputSchema,
  intent: "read",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute(_args, _permit, context) {
    return listLocalBotPeers(context.db, { userId: context.userId, botId: context.botId });
  },
});

export const createSendBotMessage = (storage?: AttachmentStorage) => defineTool({
  surfaces: ["chat", "task", "routine", "group"],
  area: "bots", exposure: "deferred",
  name: SEND_BOT_MESSAGE_TOOL,
  description: "Send a private message to one or more active teammates (list_agents gives their IDs): ask, assign work, share news or answer. Optional paths are relative files in your computer, copied to each recipient. Answers to a request sent to several teammates arrive together in one later turn. Set expectsReply to false for news or results. For an incoming request, answer only its sender using that request's deliveryId as replyToMessageId.",
  inputSchema: QueueBotMessageSchema,
  legacyApprovedInputSchema: QueueBotMessageSchema.extend({ paths: z.tuple([]) })
    .transform(({ paths: _paths, ...message }) => message),
  intent: "write",
  describe(args, context) {
    // Every recipient is part of what is decided and approved.
    return { threadId: context.threadId, recipientBotId: sendRecipients(args).join(","),
      ...(args.replyToMessageId ? { deliveryId: args.replyToMessageId.toLowerCase() } : {}) };
  },
  recoverCommitted(context, effect) {
    return readBotDeliveryReceipt(context.db, { userId: context.userId, threadId: context.threadId, effectId: effect.id, argsFingerprint: effect.argsFingerprint });
  },
  async execute(message, permit, context) {
    const { effect, db, userId, threadId, runId } = context;
    if (!effect?.lease || context.signal.aborted) throw new ToolRefusedError("This send has no active run lease.");
    const recipients = sendRecipients(message);
    if (recipients.includes(context.botId)) throw new ToolRefusedError("Every recipient must be another active teammate.");
    const run = await getRunForThreadUser(db, { userId, threadId, runId });
    const replyTo = message.replyToMessageId?.toLowerCase();
    const request = run?.botMessage;
    if (request ? !request.expectsReply || replyTo !== request.deliveryId || recipients.length !== 1 || recipients[0] !== request.senderBotId : replyTo !== undefined) {
      throw new ToolRefusedError("Only the current incoming request can be answered, and only to its sender.");
    }
    context.signal.throwIfAborted();
    context.redeem(permit);
    for (const botId of recipients) {
      if (!(await ensureLocalBotInbox(db, { userId, botId }))) throw new ToolRefusedError("A recipient is unavailable.");
    }
    const lease = effect.lease;
    const attachments = await collectAttachments(message.paths, null, permit, context, storage);
    const queued = await db.transaction((tx) => queueBotDelivery(tx, { lease, effectId: effect.id, argsFingerprint: effect.argsFingerprint, message, attachments }));
    if (queued.ok) return queued.receipt;
    throw new ToolRefusedError(queued.reason === "already_replied" ? "This request already received a reply." :
      queued.reason === "invalid_reply" ? "Only the current incoming request can be answered." : "The message cannot be queued.");
  },
});

export const interruptAgent = defineTool({
  surfaces: ["chat", "task", "routine", "group"],
  area: "bots", exposure: "deferred",
  name: INTERRUPT_AGENT_TOOL,
  description: "Take back work you gave a teammate: cancels your queued messages to it, and stops its running turn when that turn works only on your messages. The teammate is told why (reason) and gets no reply duty. A turn that a person, a routine, a group or another teammate started is never stopped.",
  inputSchema: InterruptAgentInputSchema,
  intent: "write",
  describe: (args, context) => ({ threadId: context.threadId, recipientBotId: args.agentId.toLowerCase() }),
  async execute({ agentId, reason }, permit, context) {
    const { effect, db, userId, threadId, runId } = context;
    if (!effect) throw new ToolRefusedError("This call has no recorded effect.");
    context.signal.throwIfAborted();
    context.redeem(permit);
    const result = await interruptBotWork(db, {
      userId, callerBotId: context.botId, sourceThreadId: threadId, sourceRunId: runId, effectId: effect.id, argsFingerprint: effect.argsFingerprint, targetBotId: agentId, reason,
    });
    if (result.status === "not_found") throw new ToolRefusedError("No active local teammate has that ID. Use list_agents.");
    if (result.status === "refused") {
      const why = result.reason === "self" ? "You cannot interrupt yourself."
        : result.reason === "shared_work" ? "That turn also works on messages from others, so only the person can stop it."
          : "That turn is not working on your messages, so you cannot stop it.";
      throw new ToolRefusedError(result.cancelledMessages > 0 ? `${why} Your ${result.cancelledMessages} queued message(s) to it were cancelled.` : why);
    }
    if (result.stop) await requestRunStop(db, { userId, ...result.stop });
    return { interruptedRunId: result.interruptedRunId, cancelledMessages: result.cancelledMessages };
  },
});
import { z } from "zod";
