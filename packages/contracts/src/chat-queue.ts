import { z } from "zod";
import { BOT_MESSAGE_MAX_CHARACTERS } from "./bot-messaging.ts";
import { RunIdSchema } from "./run-requests.ts";
import { VoiceTurnSchema } from "./voice.ts";
import { AttachmentsSchema, ChatArtifactIdsSchema } from "./artifacts.ts";

export const CHAT_QUEUE_STATUSES = ["queued", "steering", "steered", "sent", "cancelled"] as const;
export const CHAT_QUEUE_REASONS = ["provider_unsupported", "steer_failed"] as const;
export type ChatQueueStatus = (typeof CHAT_QUEUE_STATUSES)[number];
export type ChatQueueReason = (typeof CHAT_QUEUE_REASONS)[number];

const text = z.string().max(BOT_MESSAGE_MAX_CHARACTERS).refine((value) => !value.includes("\0"));
export const EnqueueChatMessageSchema = z.object({ messageId: RunIdSchema, text, voice: VoiceTurnSchema, artifactIds: ChatArtifactIdsSchema.optional() })
  .strict().refine((item) => Boolean(item.text.trim() || item.artifactIds?.length));
export const EditChatMessageSchema = z.object({ text }).strict();
export const ChatQueueResponseSchema = z.object({ status: z.enum(CHAT_QUEUE_STATUSES) }).strict();
export const PendingChatQueueItemSchema = z.object({
  id: RunIdSchema,
  text,
  voice: VoiceTurnSchema,
  attachments: AttachmentsSchema.optional(),
  status: z.enum(["queued", "steering"]),
  reason: z.enum(CHAT_QUEUE_REASONS).nullable(),
}).strict().refine(({ status, reason, text, attachments }) => Boolean(text.trim() || attachments?.length) &&
  (status === "queued" || (reason === null && !attachments?.length)));
export type PendingChatQueueItem = z.infer<typeof PendingChatQueueItemSchema>;
