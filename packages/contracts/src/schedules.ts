import { z } from "zod";
import { RUN_STATUSES } from "./run-status.ts";
export const TASK_CHECK_IN_PROMPT = "Check the sources I specify for new work. When you find a concrete follow-up, use task_create to give it a title and a self-contained brief. Avoid duplicates and finish quietly when there is nothing to do.";

export const REPORT_ROUTINE_OUTCOME_TOOL = "report_outcome";
export const RoutineOutcomeSchema = z.object({
  notify: z.boolean().describe("Whether this routine has an update worth surfacing."),
  urgency: z.enum(["now", "digest", "none"]).describe("Show the update now, include it in the next daily digest, or finish quietly."),
  summary: z.string().trim().min(1).max(500).optional().describe("A short summary for the notification."),
  proposeDone: z.boolean().optional().describe("Ask the owner to confirm that the reported work is complete."),
}).strict().refine((outcome) => !outcome.proposeDone || (outcome.notify && outcome.urgency === "now"), {
  message: "A completion proposal needs an immediate notification",
  path: ["proposeDone"],
});
export type RoutineOutcome = z.infer<typeof RoutineOutcomeSchema>;

export function routineOutcomeIsQuiet(outcome: RoutineOutcome | null): boolean {
  return outcome !== null && (!outcome.notify || outcome.urgency === "none");
}


export const AccountTimezoneSchema = z.object({ timezone: z.string().max(100).refine((zone) => {
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; }
}, "Invalid IANA timezone") }).strict();

export const AdoptAccountTimezoneSchema = AccountTimezoneSchema.refine(
  ({ timezone }) => !/^[+-]/.test(timezone),
  { path: ["timezone"], message: "Invalid IANA timezone" },
);

const CronTriggerSchema = z.object({ type: z.literal("cron"), cron: z.string().trim().min(1).max(100), timezone: z.string().trim().min(1).max(100) }).strict();
const OnceTriggerSchema = z.object({ type: z.literal("once"), runAt: z.string().datetime({ offset: true }) }).strict();
const DelayTriggerSchema = z.object({ type: z.literal("delay"), delaySeconds: z.number().int().positive().max(31_536_000) }).strict();
export const ScheduleTriggerSchema = z.discriminatedUnion("type", [CronTriggerSchema, OnceTriggerSchema]);
export const ScheduleTriggerInputSchema = z.discriminatedUnion("type", [CronTriggerSchema, OnceTriggerSchema, DelayTriggerSchema]);
export const ROUTINE_PAUSE_REASONS = ["disabled", "access_revoked", "bot_archived", "thread_archived", "invalid_schedule"] as const;
export type RoutinePauseReason = (typeof ROUTINE_PAUSE_REASONS)[number];
export const ThinkingLevelSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh"]);
export const RoutineHookPayloadSchema = z.object({ encoding: z.enum(["utf8", "base64"]), data: z.string() }).strict();
const fields = {
  name: z.string().trim().min(1).max(200).optional(),
  cron: z.string().trim().min(1).max(100).optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  startAt: z.string().datetime({ offset: true }).optional(),
  crons: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  triggers: z.array(ScheduleTriggerInputSchema).max(20).optional(),
  prompt: z.string().trim().min(1).max(16_384),
  modelId: z.string().trim().min(1).max(200).nullable().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable().optional(),
  webhookEnabled: z.boolean().optional(),
  githubEnabled: z.boolean().optional(),
  notify: z.boolean().optional(),
  notificationBindingIds: z.array(z.string().uuid()).max(10).refine((ids) => new Set(ids).size === ids.length, "Duplicate notification binding").optional(),
  messageProvider: z.enum(["slack", "teams"]).nullable().optional(),
};
export const CreateScheduleBodySchema = z.object({ ...fields, botId: z.string(), threadId: z.string().optional(), channelId: z.string().optional() }).strict().refine((body) => body.crons ? body.cron === undefined && body.triggers === undefined && (body.crons.length > 0 || body.webhookEnabled === true || body.githubEnabled === true || !!body.messageProvider) : body.triggers ? body.cron === undefined && body.timezone === undefined && (body.triggers.length > 0 || body.webhookEnabled === true || body.githubEnabled === true || !!body.messageProvider) : body.cron !== undefined);
export const UpdateScheduleBodySchema = z.object({ ...fields, threadId: z.string().nullable().optional() }).partial().strict().refine((body) => Object.keys(body).length > 0 && !(body.triggers && (body.crons !== undefined || body.cron !== undefined || body.timezone !== undefined)) && !(body.crons && body.cron !== undefined));
export const ScheduleSchema = z.object({
  notify: z.boolean().default(true), notificationBindingIds: z.array(z.string().uuid()).default([]),
  name: z.string(), cron: z.string().nullable(), timezone: z.string().nullable(), prompt: z.string(),
  triggers: z.array(ScheduleTriggerSchema), modelId: z.string().nullable(), thinkingLevel: ThinkingLevelSchema.nullable(), webhookEnabled: z.boolean(), githubEnabled: z.boolean().default(false), messageProvider: z.enum(["slack", "teams"]).nullable().default(null),
  id: z.string().uuid(), botId: z.string().uuid(), threadId: z.string().uuid(), enabled: z.boolean(),
  pauseReason: z.enum(ROUTINE_PAUSE_REASONS).nullable().optional(),
  /** Managers can inspect and pause a routine whose creator is another person. */
  managed: z.boolean().optional(),
  /** A group routine posts its prompt to this group as a request for its bot. */
  channelId: z.string().uuid().nullable().default(null),
  nextRunAt: z.string().datetime().nullable(), createdAt: z.string().datetime(), updatedAt: z.string().datetime(),
});
export const ScheduleResponseSchema = z.object({ schedule: ScheduleSchema });
export const ScheduleListResponseSchema = z.object({ schedules: z.array(ScheduleSchema) });
export const HookProviderSchema = z.enum(["webhook", "github"]);
export const BotIntegrationSchema = z.object({ id: z.string().uuid(), provider: HookProviderSchema, enabled: z.boolean(), configured: z.boolean(), revision: z.number().int().positive() });
export const BotIntegrationListSchema = z.object({ integrations: z.array(BotIntegrationSchema) });
export const BotHookSetupSchema = z.object({ provider: HookProviderSchema, secret: z.string(), secretId: z.string().uuid(), maxBodyBytes: z.number().int().positive() });
/** POST /api/routines/:id/run: the queued run of a routine run once now. */
/** A bot routine queues a run in its thread; a group routine posts its request in the group. */
export const RoutineRunNowResponseSchema = z.union([
  z.object({ runId: z.string().uuid(), threadId: z.string().uuid() }).strict(),
  z.object({ channelId: z.string().uuid() }).strict(),
]);
export type RoutineRunNowResponse = z.infer<typeof RoutineRunNowResponseSchema>;
export const BotHookAcceptedSchema = z.object({ runId: z.string().uuid().nullable() });
export type CreateScheduleBody = z.infer<typeof CreateScheduleBodySchema>;
export type UpdateScheduleBody = z.infer<typeof UpdateScheduleBodySchema>;
export type Schedule = z.infer<typeof ScheduleSchema>;
export type ScheduleTrigger = z.infer<typeof ScheduleTriggerSchema>;
export type ScheduleTriggerInput = z.infer<typeof ScheduleTriggerInputSchema>;
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;
export type RoutineHookPayload = z.infer<typeof RoutineHookPayloadSchema>;
export type BotHookSetup = z.infer<typeof BotHookSetupSchema>;

export const ScheduleFireQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export const ScheduleFireSchema = z.object({
  id: z.string().uuid(), scheduledFor: z.string().datetime(),
  status: z.enum(["pending", "fired", "skipped", "failed"]), reason: z.string().nullable(),
  runId: z.string().uuid().nullable(), threadId: z.string().uuid().nullable(),
  runStatus: z.enum(RUN_STATUSES).nullable().optional(), finishedAt: z.string().datetime().nullable().optional(),
});
export const ScheduleFireListSchema = z.object({ fires: z.array(ScheduleFireSchema), nextOffset: z.number().int().nullable(), nextCursor: z.string().uuid().nullable().optional() });
export type ScheduleFire = z.infer<typeof ScheduleFireSchema>;

export const RoutineRunsQuerySchema = z.object({
  cursor: z.string().refine((value) => value.split("/").length === 2 && value.split("/").every((id) => z.string().uuid().safeParse(id).success)).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
}).strict();
export const RoutineRunListSchema = z.object({
  runs: z.array(z.object({
    runId: z.string().uuid(), threadId: z.string().uuid(), fireId: z.string().uuid(), status: z.enum(RUN_STATUSES),
    scheduledFor: z.string().datetime(), startedAt: z.string().datetime().nullable(), finishedAt: z.string().datetime().nullable(),
    delayMs: z.number().nonnegative().nullable(), messageId: z.string().nullable(), error: z.string().nullable(),
    reply: z.enum(["No reply", "Replied"]).nullable(),
  })), nextCursor: z.string().nullable(),
});
/** A bot's open wait: what it waits for and which routine's run wakes it. */
export const BotWaitSchema = z.object({
  id: z.string().uuid(), botId: z.string().uuid(), routineId: z.string().uuid().nullable(), note: z.string(), request: z.string(),
  createdAt: z.string().datetime(), wokenAt: z.string().datetime().nullable(),
});
export type BotWait = z.infer<typeof BotWaitSchema>;
export const BotWaitListSchema = z.object({ waits: z.array(BotWaitSchema) });
export type RoutineRun = z.infer<typeof RoutineRunListSchema>["runs"][number];
