import { z } from "zod";
import { ChannelIdSchema } from "./channels.ts";

export const ChangeEventSchema = z.discriminatedUnion("topic", [
  z.object({ topic: z.literal("tasks") }).strict(),
  z.object({ topic: z.literal("bots") }).strict(),
  z.object({ topic: z.literal("channel"), id: ChannelIdSchema }).strict(),
  z.object({ topic: z.literal("computer-activity"), id: z.string().uuid() }).strict(),
  z.object({ topic: z.literal("thread"), id: z.string().uuid() }).strict(),
]);
export type ChangeEvent = z.infer<typeof ChangeEventSchema>;

export const ChangeNotificationSchema = z.object({
  userIds: z.array(z.string().uuid()).min(1),
  change: ChangeEventSchema,
}).strict();
