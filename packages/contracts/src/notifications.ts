import { z } from "zod";
import { RUN_STATUSES } from "./run-status.ts";

export const ExpoPushTokenSchema = z.string().max(256).regex(/^(?:Expo|Exponent)PushToken\[[A-Za-z0-9_-]+\]$/);
export const MobilePushBodySchema = z.object({ token: ExpoPushTokenSchema }).strict();
export const MobilePushStatusSchema = z.object({ enabled: z.boolean(), registrationId: z.string().uuid().nullable() }).strict();
export const MobilePushRegistrationSchema = z.object({ registrationId: z.string().uuid() }).strict();
export const MobilePushDataSchema = z.object({ threadId: z.string().uuid() }).strict();
export const NotificationQuerySchema = z.object({ cursor: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(20),
  completion: z.literal("proposed_done").optional() }).strict();
export const NotificationReadBodySchema = z.object({ read: z.boolean() }).strict();
export const NotificationCompletionSchema = z.enum(["proposed_done", "done"]);
export type NotificationCompletion = z.infer<typeof NotificationCompletionSchema>;
export const NotificationSchema = z.object({ id: z.string().uuid(), botId: z.string().uuid(), threadId: z.string().uuid(), runId: z.string().uuid(), outcome: z.enum(RUN_STATUSES), title: z.string(), preview: z.string().optional(), read: z.boolean(), externalSkipped: z.number().int().nonnegative(), createdAt: z.string().datetime(),
  completion: NotificationCompletionSchema.optional() });
export const NotificationListSchema = z.object({ notifications: z.array(NotificationSchema), nextCursor: z.string().uuid().nullable(), unread: z.number().int().nonnegative() });
export const WorkerStatusSchema = z.object({ ready: z.boolean(), workers: z.number().int().nonnegative(), queued: z.number().int().nonnegative(), unpublished: z.number().int().nonnegative(), pendingDeliveries: z.number().int().nonnegative(), uncertainDeliveries: z.number().int().nonnegative() });
