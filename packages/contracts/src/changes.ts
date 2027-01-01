import { z } from "zod";
import { ChannelIdSchema, ChannelReadPositionSchema } from "./channels.ts";
import { ThreadReadPositionSchema } from "./threads.ts";

export const ChangeEventSchema = z.discriminatedUnion("topic", [
  z.object({ topic: z.literal("tasks") }).strict(),
  z.object({ topic: z.literal("bots") }).strict(),
  z.object({ topic: z.literal("channel"), id: ChannelIdSchema }).strict(),
  z.object({ topic: z.literal("computer-activity"), id: z.string().uuid() }).strict(),
  z.object({ topic: z.literal("thread"), id: z.string().uuid() }).strict(),
  // Only the read position moved: clients update unread state in place and keep the content they show.
  z.object({ topic: z.literal("thread-read"), id: z.string().uuid(), position: ThreadReadPositionSchema }).strict(),
  z.object({ topic: z.literal("channel-read"), id: ChannelIdSchema, position: ChannelReadPositionSchema }).strict(),
  // Host invitations were created, revoked or accepted. Sent to the owner and admins.
  z.object({ topic: z.literal("invitations") }).strict(),
  // A secret request of the actor was opened, answered, cancelled or expired.
  z.object({ topic: z.literal("vault-requests") }).strict(),
  // The actor's own desktop computers paired, connected, changed state, disconnected or were removed.
  z.object({ topic: z.literal("user-computers") }).strict(),
]);
export type ChangeEvent = z.infer<typeof ChangeEventSchema>;

export const ChangeNotificationSchema = z.object({
  userIds: z.array(z.string().uuid()).min(1),
  change: ChangeEventSchema,
}).strict();
