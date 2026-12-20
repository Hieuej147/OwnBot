import { z } from "zod";
import { RemoteAgentSecretHeaderSchema } from "./bots.ts";

const userId = z.string().uuid();
export const REMOTE_DELETE_MAX_ATTEMPTS = 3;
export const BackgroundJobSchema = z.discriminatedUnion("name", [
  z.object({ name: z.literal("remote.delete"), payload: z.object({
    userId, botId: z.string().uuid(), threadId: z.string().uuid(), endpointUrl: z.string().min(1).max(2048),
    credential: z.object({ userId, secretId: z.string().uuid(), header: RemoteAgentSecretHeaderSchema }).strict().nullable(),
    attempt: z.number().int().min(1).max(REMOTE_DELETE_MAX_ATTEMPTS),
  }).strict() }).strict(),
  z.object({ name: z.literal("task.start"), payload: z.object({
    userId, taskId: z.string().uuid(), updateId: z.string().uuid().optional(), retryOfRunId: z.string().uuid().optional(),
  }).strict() }).strict(),
  z.object({ name: z.literal("task.continue"), payload: z.object({ userId, taskId: z.string().uuid() }).strict() }).strict(),
  z.object({ name: z.literal("task.notice"), payload: z.object({ userId, threadId: z.string().uuid() }).strict() }).strict(),
  z.object({ name: z.literal("run.continue"), payload: z.object({ userId, threadId: z.string().uuid(), runId: z.string().uuid() }).strict() }).strict(),
  z.object({ name: z.literal("routine.recover"), payload: z.object({ userId, threadId: z.string().uuid(), runId: z.string().uuid(), action: z.enum(["retry", "backoff", "clear"]) }).strict() }).strict(),
  z.object({ name: z.literal("routine.wakeup"), payload: z.object({ userId, routineId: z.string().uuid(), scheduledFor: z.string().datetime({ offset: true }) }).strict() }).strict(),
  z.object({ name: z.literal("messaging.deliver"), payload: z.object({ userId, deliveryId: z.string().uuid() }).strict() }).strict(),
  z.object({ name: z.literal("bot.delivery"), payload: z.object({ userId, deliveryId: z.string().uuid() }).strict() }).strict(),
  z.object({ name: z.literal("bot.reply"), payload: z.object({ userId, deliveryId: z.string().uuid(), runId: z.string().uuid() }).strict() }).strict(),
  z.object({ name: z.literal("channel.task"), payload: z.object({ userId, taskId: z.string().uuid() }).strict() }).strict(),
  z.object({ name: z.literal("channel.result"), payload: z.object({ userId, taskId: z.string().uuid(), runId: z.string().uuid() }).strict() }).strict(),
  z.object({ name: z.literal("chat.queue"), payload: z.object({ userId, threadId: z.string().uuid() }).strict() }).strict(),
  // The lead chooses who answers a channel message that named nobody.
  z.object({ name: z.literal("channel.route"), payload: z.object({ userId, sendId: z.string().uuid() }).strict() }).strict(),
  // One per channel: folds older messages into the group summary with the model of the member whose turn just ended.
  z.object({ name: z.literal("channel.summary"), payload: z.object({ userId, channelId: z.string().uuid(), botId: z.string().uuid() }).strict() }).strict(),
  z.object({ name: z.literal("memory.review"), payload: z.object({ userId, botId: z.string().uuid(), threadId: z.string().uuid() }).strict() }).strict(),
  z.object({ name: z.literal("memory.sync"), payload: z.object({ userId, botId: z.string().uuid(), memoryId: z.string().uuid().optional() }).strict() }).strict(),
  z.object({ name: z.literal("teach.expire"), payload: z.object({ userId, botId: z.string().uuid(), id: z.string().uuid() }).strict() }).strict(),
  z.object({ name: z.literal("push.send"), payload: z.object({ userId, eventId: z.string().uuid() }).strict() }).strict(),
  z.object({ name: z.literal("push.receipt"), payload: z.object({ userId, batchId: z.string().uuid() }).strict() }).strict(),
]);
export type BackgroundJob = z.infer<typeof BackgroundJobSchema>;
export type BackgroundJobName = BackgroundJob["name"];

/** Keys are generated from validated scope, never supplied by an HTTP client. */
export function backgroundJobKey(input: BackgroundJob): string {
  const job = BackgroundJobSchema.parse(input);
  if (job.name === "remote.delete") {
    return `${job.payload.userId.toLowerCase()}:${job.name}:${job.payload.threadId.toLowerCase()}`;
  }
  if (job.name === "push.send" || job.name === "push.receipt") {
    const id = job.name === "push.send" ? job.payload.eventId : job.payload.batchId;
    return `${job.payload.userId.toLowerCase()}:${job.name}:${id.toLowerCase()}`;
  }
  if (job.name === "memory.sync") {
    const { userId, botId, memoryId } = job.payload;
    return `${userId.toLowerCase()}:${job.name}:${botId.toLowerCase()}${memoryId ? `:${memoryId.toLowerCase()}` : ""}`;
  }
  if (job.name === "teach.expire") {
    const { userId, botId, id } = job.payload;
    return `${userId.toLowerCase()}:${job.name}:${botId.toLowerCase()}:${id.toLowerCase()}`;
  }
  const entity = job.name === "run.continue" || job.name === "routine.recover" ? job.payload.runId : job.name === "routine.wakeup" ? job.payload.routineId
    : job.name === "task.start" || job.name === "task.continue" || job.name === "channel.task" || job.name === "channel.result" ? job.payload.taskId : job.name === "channel.route" ? job.payload.sendId : job.name === "channel.summary" ? job.payload.channelId : job.name === "chat.queue" || job.name === "memory.review" || job.name === "task.notice" ? job.payload.threadId : job.payload.deliveryId;
  const scope = job.name === "run.continue" || job.name === "routine.recover" ? `${job.payload.threadId.toLowerCase()}:`
    : job.name === "bot.reply" || job.name === "channel.result" ? `${job.payload.runId.toLowerCase()}:` : "";
  return `${job.payload.userId.toLowerCase()}:${job.name}:${scope}${entity.toLowerCase()}`;
}

export const JobReceiptSchema = z.object({
  userId,
  key: z.string().min(1).max(150),
  revision: z.number().int().min(1).max(2_147_483_647),
}).strict();
export type JobReceipt = z.infer<typeof JobReceiptSchema>;

export const QueuedJobSchema = z.object({ job: BackgroundJobSchema, receipt: JobReceiptSchema }).strict().superRefine(({ job, receipt }, context) => {
  if (receipt.userId !== job.payload.userId || receipt.key !== backgroundJobKey(job)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Job receipt scope mismatch" });
  }
});
export type QueuedJob = z.infer<typeof QueuedJobSchema>;
