import { z } from "zod";
import { RUN_STATUSES } from "./run-status.ts";

export const ExpoPushTokenSchema = z.string().max(256).regex(/^(?:Expo|Exponent)PushToken\[[A-Za-z0-9_-]+\]$/);
export const MobilePushBodySchema = z.object({ token: ExpoPushTokenSchema }).strict();
export const MobilePushStatusSchema = z.object({ enabled: z.boolean(), registrationId: z.string().uuid().nullable() }).strict();
export const MobilePushRegistrationSchema = z.object({ registrationId: z.string().uuid() }).strict();
export const MobilePushDeliverySchema = z.object({ androidHeadless: z.boolean() }).strict();
export const MobilePushSettingsSchema = z.object({ messages: z.boolean(), attention: z.boolean(), routines: z.boolean() }).strict();
export const MobilePushSettingsPatchSchema = MobilePushSettingsSchema.partial().refine(
  (settings) => Object.values(settings).some((value) => value !== undefined), "Provide at least one notification setting.",
);
export type MobilePushSettings = z.infer<typeof MobilePushSettingsSchema>;
export type MobilePushSettingsPatch = z.infer<typeof MobilePushSettingsPatchSchema>;
export const MobilePushKindSchema = z.enum(["reply", "waiting", "routine", "task_review"]);
export type MobilePushKind = z.infer<typeof MobilePushKindSchema>;
export const MOBILE_PUSH_CHANNELS = { reply: "messages", waiting: "attention", routine: "routines", task_review: "attention" } as const satisfies Record<MobilePushKind, keyof MobilePushSettings>;
export const MobilePushDataSchema = z.object({
  threadId: z.string().uuid(), groupId: z.string().uuid().optional(), groupMessageId: z.string().uuid().optional(),
  taskId: z.string().uuid().optional(), subjectId: z.string().uuid().optional(), kind: MobilePushKindSchema.optional(), unreadCount: z.number().int().nonnegative().optional(),
  taskStatus: z.enum(["ready_for_review", "failed"]).optional(),
}).strict();
export type MobilePushData = z.infer<typeof MobilePushDataSchema>;
export const AndroidHeadlessPushDataSchema = MobilePushDataSchema.extend({
  registrationId: z.string().uuid(), kind: MobilePushKindSchema,
});
export const NotificationQuerySchema = z.object({ cursor: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(20),
  completion: z.literal("proposed_done").optional() }).strict();
export const NotificationReadBodySchema = z.object({ read: z.boolean() }).strict();
export const NotificationCompletionSchema = z.enum(["proposed_done", "done"]);
export type NotificationCompletion = z.infer<typeof NotificationCompletionSchema>;
export const NotificationSchema = z.object({ id: z.string().uuid(), botId: z.string().uuid(), threadId: z.string().uuid(), runId: z.string().uuid(), outcome: z.enum(RUN_STATUSES), title: z.string(), preview: z.string().optional(), read: z.boolean(), externalSkipped: z.number().int().nonnegative(), createdAt: z.string().datetime(),
  completion: NotificationCompletionSchema.optional() });
export const NotificationListSchema = z.object({ notifications: z.array(NotificationSchema), nextCursor: z.string().uuid().nullable(), unread: z.number().int().nonnegative() });
export const WorkerStatusSchema = z.object({ ready: z.boolean(), workers: z.number().int().nonnegative(), queued: z.number().int().nonnegative(), unpublished: z.number().int().nonnegative(), pendingDeliveries: z.number().int().nonnegative(), uncertainDeliveries: z.number().int().nonnegative(), draining: z.enum(["backup", "update"]).optional() });
