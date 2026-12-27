import { z } from "zod";
import { A2uiUserActionSchema } from "./a2ui.ts";
import { ApiKeyNameSchema } from "./api-keys.ts";
import { RichUiModeSchema } from "./bots.ts";
import { AttachmentsSchema } from "./artifacts.ts";
import { BotMessageOriginSchema } from "./bot-messaging.ts";
import { ApprovalAnswerSchema } from "./interrupts.ts";
import { AuditTargetSchema } from "./audit-events.ts";
import { ACTION_INTENTS } from "./policy.ts";
import { RUNTIME_KINDS } from "./runtime.ts";
import { GatewayAccountRevisionSchema, ModelGatewayDeploymentSchema, ProviderIdSchema } from "./providers.ts";
import { RoutineHookPayloadSchema, ThinkingLevelSchema } from "./schedules.ts";
import { TASK_NOTICE_CONTEXT_BYTES } from "./tasks.ts";
import { utf8Bytes } from "./untrusted-json.ts";
import { VoiceTurnSchema } from "./voice.ts";

const answer = z.enum(["approved", "rejected", "cancelled"]);
const uuid = z.string().uuid();
export const ExecutionIntentSchema = z.object({
  version: z.literal(1),
  bot: z.object({
    id: uuid, instructions: z.string(), modelId: z.string().nullable(),
    runtimeKind: z.enum(RUNTIME_KINDS), runtimeEndpointUrl: z.string().nullable(),
    remoteSurfaceEpoch: z.number().int().nonnegative().safe().optional(),
    provider: ProviderIdSchema.nullable().optional(),
    personalProvider: z.discriminatedUnion("mode", [
      z.object({ mode: z.literal("own_sign_in"), revision: z.number().int().positive() }).strict(),
      z.object({
        mode: z.literal("personal_gateway"), deployment: ModelGatewayDeploymentSchema, revision: GatewayAccountRevisionSchema,
      }).strict(),
    ]).optional(),
    name: z.string().optional(), richUi: RichUiModeSchema.optional(), memberEdited: z.boolean().optional(),
    thinkingLevel: ThinkingLevelSchema.nullable(), reasoningDisplay: z.enum(["on", "off"]),
  }).strict(),
  initiator: z.enum(["person", "routine", "bot"]),
  botMessage: BotMessageOriginSchema.optional(),
  thinkingLevel: ThinkingLevelSchema.optional(),
  untrustedPayload: RoutineHookPayloadSchema.optional(),
  compactContext: z.literal(true).optional(),
  continuesRoutine: z.boolean(),
  backgroundWork: z.literal(true).optional(),
  webChat: z.boolean().optional(),
  taskReports: z.object({
    context: z.string().max(TASK_NOTICE_CONTEXT_BYTES).refine((value) => utf8Bytes(value) <= TASK_NOTICE_CONTEXT_BYTES),
    notice: z.literal(true).optional(),
  }).strict().optional(),
  vaultResult: z.object({
    name: ApiKeyNameSchema,
    status: z.enum(["saved", "skipped"]),
  }).strict().optional(),
  surfaceActionFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  surfaceAction: A2uiUserActionSchema.optional(),
  // A joined bot turn carries each teammate message with its own sender.
  // setup: written by OwnBot for the bot (its welcome), stored as a message people never see.
  userMessages: z.array(z.object({ id: z.string(), text: z.string(), botMessage: BotMessageOriginSchema.optional(), attachments: AttachmentsSchema.optional(), setup: z.literal(true).optional(), voice: VoiceTurnSchema }).strict()),
  resume: z.array(z.object({
    interruptId: z.string(), answer,
    entry: z.object({ interruptId: z.string(), status: z.enum(["resolved", "cancelled"]), payload: ApprovalAnswerSchema.optional() }).strict(),
  }).strict()).nullable(),
  resumed: z.array(z.object({
    interruptId: uuid, answer, interruptedRunId: uuid, toolCallId: z.string(), tool: z.string(),
    intent: z.enum(ACTION_INTENTS), arguments: z.string(), argsFingerprint: z.string(), effectId: uuid,
    approvedAuditId: uuid.nullable(), approvedTarget: AuditTargetSchema.nullable(),
    // A hand-off answer (intents stored before GOV1 have none: they were never hand-offs).
    handOff: z.boolean().default(false),
  }).strict()),
  remote: z.array(z.object({
    interruptId: uuid, remoteInterruptId: z.string(), answer, interruptedRunId: uuid,
    toolCallId: z.string(), parentToolCallId: z.string().nullable(), subagentRunId: z.string().nullable(),
  }).strict()),
  /** Chat is linked at admission; routines are linked only after their thread is claimed. */
  admitted: z.boolean(),
  // A private delivery always runs as the bot that sent it. A bot's request to a group runs as a bot
  // too, with no delivery: its answer goes to the group, not back to a sender.
}).strict().refine((intent) => intent.botMessage === undefined || intent.initiator === "bot", "Delivery provenance requires a bot initiator")
  .refine((intent) => !intent.taskReports?.notice || (intent.initiator === "bot" &&
    !intent.userMessages.length && !intent.botMessage && !intent.resume && !intent.resumed.length && !intent.remote.length &&
    !intent.compactContext && !intent.continuesRoutine && !intent.surfaceAction), "Task notices require an assistant-only turn");
export type ExecutionIntent = z.infer<typeof ExecutionIntentSchema>;
