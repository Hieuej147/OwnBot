import { z } from "zod";
import { ATTACHMENTS_MAX_COUNT } from "./artifacts.ts";

export const LIST_BOT_PEERS_TOOL = "list_agents";
export const SEND_BOT_MESSAGE_TOOL = "send_message";
export const INTERRUPT_AGENT_TOOL = "interrupt_agent";

/** Longest teammate message. The bot_deliveries and chat_queue text checks use the same bound. */
export const BOT_MESSAGE_MAX_CHARACTERS = 100_000;
/**
 * Raw JSON budget for a send_message call. Every character of the longest text may arrive as a
 * six-byte escape, and the rest covers the recipients, paths and flags around it.
 */
export const BOT_MESSAGE_MAX_ARGUMENT_BYTES = BOT_MESSAGE_MAX_CHARACTERS * 6 + 32 * 1024;

const BOT_MESSAGE_RECIPIENTS_MAX = 16;
const INTERRUPT_REASON_MAX_CHARACTERS = 1_000;
const ATTACHMENT_PATH_MAX_LENGTH = 1_024;

const hasContent = (value: string) => value.trim().length > 0 && !value.includes("\0");

export const ListAgentsInputSchema = z.object({}).strict();

export const InterruptAgentInputSchema = z.object({
  agentId: z.string().uuid().describe("Id of the teammate whose work from you should stop."),
  reason: z.string().trim().min(1).max(INTERRUPT_REASON_MAX_CHARACTERS).refine((value) => !value.includes("\0")).optional()
    .describe("Short explanation passed on to the teammate."),
}).strict();

export const QueueBotMessageSchema = z.object({
  recipientAgentIds: z.array(z.string().uuid()).min(1).max(BOT_MESSAGE_RECIPIENTS_MAX)
    .describe("Ids from list_agents of the teammates who should receive this message."),
  text: z.string().min(1).max(BOT_MESSAGE_MAX_CHARACTERS).refine(hasContent).describe("The message, written for the teammate."),
  expectsReply: z.boolean().optional().describe("Set false for a note that needs no answer. Requests expect a reply by default."),
  replyToMessageId: z.string().uuid().nullable().optional().describe("When answering a request you received, the deliveryId it arrived with."),
  paths: z.array(z.string().min(1).max(ATTACHMENT_PATH_MAX_LENGTH).refine((value) => !value.includes("\0")))
    .max(ATTACHMENTS_MAX_COUNT).optional().describe("Workspace files to hand over with the message."),
}).strict();
export type QueueBotMessage = z.input<typeof QueueBotMessageSchema>;

/** Built from a persisted delivery, never from a client's message fields. */
export const BotMessageOriginSchema = z.object({
  deliveryId: z.string().uuid(),
  senderBotId: z.string().uuid(),
  senderName: z.string(),
  expectsReply: z.boolean(),
  replyToMessageId: z.string().uuid().optional(),
}).strict();
export type BotMessageOrigin = z.infer<typeof BotMessageOriginSchema>;

/** Why a queued delivery was dropped: its recipient went away, or the sender took it back. */
export const BOT_DELIVERY_DISCARD_REASONS = ["recipient_unavailable", "cancelled"] as const;
export type BotDeliveryDiscardReason = (typeof BOT_DELIVERY_DISCARD_REASONS)[number];

/** The longest part of a request the person sees quoted above its reply. */
export const BOT_MESSAGE_QUOTE_MAX_CHARACTERS = 280;

/**
 * What the person's chat shows of a teammate message: its origin, the chat it was sent from (a
 * link), and for a reply the start of the request it answers (a quote). The model never sees it.
 */
export const BotMessageViewSchema = BotMessageOriginSchema.extend({
  sourceThreadId: z.string().uuid().optional(),
  quote: z.string().optional(),
});
export type BotMessageView = z.infer<typeof BotMessageViewSchema>;

/**
 * Where an outgoing message stands: asked (queued), working
 * (taken in, no reply yet), delivered (a notice taken in), replied, stopped (interrupt_agent) or
 * failed (the recipient could not take it).
 */
export const BOT_MAILBOX_PROGRESS = ["asked", "working", "delivered", "replied", "stopped", "failed"] as const;
export type BotMailboxProgress = (typeof BOT_MAILBOX_PROGRESS)[number];

export const BotMailboxEntrySchema = BotMessageViewSchema.extend({
  direction: z.enum(["inbound", "outbound"]),
  status: z.enum(["queued", "admitted", "discarded"]),
  text: z.string(),
  createdAt: z.string(),
  discardReason: z.enum(BOT_DELIVERY_DISCARD_REASONS).nullable(),
  recipientBotId: z.string().uuid(),
  recipientName: z.string(),
  progress: z.enum(BOT_MAILBOX_PROGRESS),
});
export type BotMailboxEntry = z.infer<typeof BotMailboxEntrySchema>;

/** One send's receipt: a queued delivery per recipient. */
export interface BotDeliveryReceipt {
  status: "queued";
  deliveries: { recipientAgentId: string; messageId: string; threadId: string }[];
}
