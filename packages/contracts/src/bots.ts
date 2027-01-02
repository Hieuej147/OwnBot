import { z } from "zod";
import { BotAccessLevelSchema } from "./auth.ts";
import { RunActivitySourceSchema } from "./thread-history.ts";

import { AvatarConfigSchema } from "./avatar.ts";
import { BOT_MEMORY_LIMIT_MAX, BOT_MEMORY_LIMIT_MIN, MemoryReviewIntervalSchema } from "./bot-memories.ts";
import { HTTP_HEADER_NAME, RESERVED_CREDENTIAL_HEADERS } from "./mcp.ts";
import { ProviderIdSchema } from "./providers.ts";
import { ThinkingLevelSchema } from "./schedules.ts";
import { BOT_SKILLS_LIMIT, SkillIdSchema } from "./skills.ts";
import { VoiceNameSchema } from "./voice.ts";

export const BUSY_MESSAGE_MODES = ["queue", "steer"] as const;
export type BusyMessageMode = (typeof BUSY_MESSAGE_MODES)[number];
export const DEFAULT_BUSY_MESSAGE_MODE: BusyMessageMode = "steer";
export const BusyMessageModeSchema = z.enum(BUSY_MESSAGE_MODES)
  .describe("Queue waits for a new turn. Steer asks to deliver during the current turn when supported and queues otherwise.");

export const BOT_NAME_MAX_LENGTH = 100;
export const BOT_TITLE_MAX_LENGTH = 100;
export const BOT_INSTRUCTIONS_MAX_LENGTH = 20_000;
export const BOT_DESCRIPTION_MAX_LENGTH = 1_000;
const BOT_MODEL_ID_MAX_LENGTH = 200;
const BOT_POSITION_MAX = 1_000_000;

export const BotIdSchema = z.string().uuid();
export const LiftBotRestrictionBodySchema = z.object({ updatedAt: z.string().datetime() }).strict();

export const RichUiModeSchema = z.enum(["auto", "off"]);

const CliBotRuntimeSchema = z.object({ kind: z.literal("cli"), provider: ProviderIdSchema }).strict();

export const REMOTE_AGENT_DEFAULT_SECRET_HEADER = "Authorization";
const REMOTE_AGENT_SECRET_HEADER_MAX_LENGTH = 128;

/** The header a remote agent's secret is sent on: one OwnBot does not set itself. */
export const RemoteAgentSecretHeaderSchema = z
  .string()
  .trim()
  .min(1)
  .max(REMOTE_AGENT_SECRET_HEADER_MAX_LENGTH)
  .regex(HTTP_HEADER_NAME)
  .refine((header) => !RESERVED_CREDENTIAL_HEADERS.has(header.toLowerCase()), "a header OwnBot does not set itself");

/**
 * A remote runtime replaces the stored one whole: a secret not named again is cleared, so a new
 * endpoint never receives the previous endpoint's secret by accident.
 */
const RemoteBotRuntimeSchema = z
  .object({
    kind: z.literal("agui_remote"),
    endpointUrl: z.string().max(2048),
    secretId: z.string().uuid().transform((id) => id.toLowerCase()).nullable().optional(),
    secretHeader: RemoteAgentSecretHeaderSchema.nullable().optional(),
  })
  .strict()
  .refine((runtime) => (runtime.secretId == null) === (runtime.secretHeader == null), {
    message: "secretId and secretHeader go together", path: ["secretHeader"],
  });

// strict(): server-owned fields (id, userId, archivedAt) are rejected, not ignored.
const BotBodySchema = z
  .object({
    name: z.string().trim().min(1).max(BOT_NAME_MAX_LENGTH),
    title: z.string().trim().max(BOT_TITLE_MAX_LENGTH).refine((value) => !value.includes("\u0000")).optional(),
    description: z.string().max(BOT_DESCRIPTION_MAX_LENGTH).optional(),
    instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
    color: z
      .string()
      .regex(/^#[0-9a-f]{6}$/i)
      .optional(),
    // null resets the avatar to the one derived from the bot id.
    avatar: AvatarConfigSchema.nullable().optional(),
    // null clears the bot's model: runs fall back to the provider default.
    modelId: z.string().trim().min(1).max(BOT_MODEL_ID_MAX_LENGTH).nullable().optional(),
    thinkingLevel: ThinkingLevelSchema.nullable().optional(),
    reasoningDisplay: z.enum(["on", "off"]).optional(),
    richUi: RichUiModeSchema.optional(),
    remoteFilesInPages: z.boolean().optional(),
    // A null preference delegates the choice to the host default.
    busyMessageMode: BusyMessageModeSchema.nullable().optional(),
    voice: VoiceNameSchema.nullable().optional(),
    // What runs the bot's turns; the endpoint URL is checked by checkRemoteAgentEndpoint after parsing.
    runtime: z
      .union([RemoteBotRuntimeSchema, CliBotRuntimeSchema])
      .optional(),
    pinned: z.boolean().optional(),
    position: z.number().int().min(0).max(BOT_POSITION_MAX).optional(),
    // How many memories the bot keeps. Lowering the limit below the current count blocks additions and preserves existing memories.
    memoryLimit: z.number().int().min(BOT_MEMORY_LIMIT_MIN).max(BOT_MEMORY_LIMIT_MAX).optional(),
    memoryReviewInterval: MemoryReviewIntervalSchema.optional(),
  })
  .strict();

/**
 * A connection test before saving reads the first events of one POST and then tries GET /info.
 * It uses the credential typed in the form or, with botId, the bot's saved secret.
 */
export const RemoteAgentTestBodySchema = z
  .object({
    endpointUrl: z.string().max(2048),
    botId: BotIdSchema.optional(),
    credential: z.object({ header: RemoteAgentSecretHeaderSchema, value: z.string().min(1).max(4096) }).strict().optional(),
  })
  .strict();
export type RemoteAgentTestBody = z.infer<typeof RemoteAgentTestBodySchema>;

/** Why a test failed: a URL refusal (EndpointUrlRefusal) or one of these. */
export const REMOTE_AGENT_TEST_FAILURES = [
  "timeout", "unreachable", "unauthorized", "http_error", "not_agui", "broken", "secret_unavailable",
] as const;
/** Text an agent reports about itself: one line with no control or direction-changing characters. */
const plainText = (max: number) => z.string().min(1).max(max)
  .refine((value) => !/[\p{Cc}\p{Bidi_Control}]/u.test(value), "plain text without control characters");

export const RemoteAgentIdentitySchema = z.object({
  name: plainText(BOT_NAME_MAX_LENGTH).optional(),
  description: plainText(BOT_DESCRIPTION_MAX_LENGTH).optional(),
  version: z.string().min(1).max(64).optional(),
  hostTools: z.array(z.string().min(1).max(64)).max(32).optional(),
}).strict();
export type RemoteAgentIdentity = z.infer<typeof RemoteAgentIdentitySchema>;

export const RemoteAgentTestResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), events: z.array(z.string().max(64)).max(32), identity: RemoteAgentIdentitySchema.optional() }).strict(),
  z.object({ ok: z.literal(false), reason: z.string().max(64), status: z.number().int().optional() }).strict(),
]);
export type RemoteAgentTestResult = z.infer<typeof RemoteAgentTestResultSchema>;

export const CreateBotBodySchema = BotBodySchema
  // The bot greets the person in its first chat (a hidden setup turn).
  .extend({
    welcome: z.boolean().optional(),
    skillIds: z.array(SkillIdSchema).max(BOT_SKILLS_LIMIT)
      .refine((ids) => new Set(ids).size === ids.length, "Each skill can only be selected once.").optional(),
  })
  .strict();

export const UpdateBotBodySchema = BotBodySchema
  .partial()
  .strict()
  .refine((fields) => Object.keys(fields).length > 0, { message: "no fields to update" });


export const BotRecordSchema = z.object({
  workspaceOwned: z.boolean().optional(),
  accessLevel: BotAccessLevelSchema.exclude(["none"]).optional(), memberPrivate: z.boolean().optional(), memberEdited: z.boolean().optional(),
  id: z.string(), name: z.string(), title: z.string().optional(), description: z.string(), instructions: z.string(), color: z.string(),
  avatar: AvatarConfigSchema.nullable(), modelId: z.string().nullable(),
  thinkingLevel: ThinkingLevelSchema.nullable(), reasoningDisplay: z.enum(["on", "off"]),
  richUi: RichUiModeSchema.optional(),
  remoteFilesInPages: z.boolean().optional(),
  busyMessageMode: BusyMessageModeSchema.nullable().optional(),
  voice: VoiceNameSchema.optional(),
  runtime: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("agui_remote"), endpointUrl: z.string(),
      secretId: z.string().nullable().optional(), secretHeader: z.string().nullable().optional() }),
    CliBotRuntimeSchema.extend({ provider: ProviderIdSchema.nullable() }),
  ]),
  pinned: z.boolean(), position: z.number(), memoryLimit: z.number().int(),
  memoryReviewInterval: MemoryReviewIntervalSchema,
  archivedAt: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(),
});
/** What a queued or running run of a chat is doing, as the bot list poll sees it. */
export const ThreadRunStateSchema = z.object({
  /** Waiting for a worker, with no output yet. */
  queued: z.boolean(),
  /** The provider's latest signal is a retry (429). */
  retry: z.boolean(),
  /** Text, reasoning, or a tool call has arrived. */
  hasParts: z.boolean(),
  /** A tool that passes work on is still open, or a message to a bot is still undelivered. */
  handoff: z.boolean(),
  source: RunActivitySourceSchema.optional(),
});

/** The caller's chat of the bot with active or recent work: its newest relevant run. */
export const ThreadRunActivitySchema = z.object({
  threadId: z.string().uuid(),
  runId: z.string().uuid(),
  /** Null once the run ended. */
  run: ThreadRunStateSchema.nullable(),
  /** An approval or question in this chat waits for the person. */
  waiting: z.boolean(),
  /** The run failed in the last minute; a user stop is no failure. */
  failure: z.enum(["rate-limit", "failed"]).nullable(),
  /** When that failed run ended, so a client drops the failure a minute later. Null without a failure; absent from older hosts. */
  failedAt: z.string().datetime().nullable().optional(),
  /** The run completed in the last minute. */
  completedAt: z.string().datetime().nullable(),
});
export type ThreadRunActivity = z.infer<typeof ThreadRunActivitySchema>;

export const BotRunActivitySchema = z.object({
  /** Kept for older clients: motion for the caller's active run. */
  running: z.enum(["routine", "handoff", "working"]).nullable(),
  /** Kept for older clients: the latest run failed in the last minute. */
  lastFailure: z.enum(["rate-limit", "failed"]).nullable(),
  /** One entry per chat with active or recent work, active first, then newest. */
  chats: z.array(ThreadRunActivitySchema).default([]),
});
export type BotRunActivity = z.infer<typeof BotRunActivitySchema>;

export const BotOverviewSchema = BotRecordSchema.extend({
  lastActivityAt: z.string().nullable(), lastMessagePreview: z.string().nullable(),
  /** Open, unexpired interrupts, including approvals and questions. */
  pendingApprovals: z.number(),
  /** The earliest deadline among those interrupts: expiry writes nothing, so refresh at this time. */
  pendingApprovalsExpireAt: z.string().datetime().nullable().optional(),
  unreadChats: z.number().int().nonnegative().default(0),
  activity: BotRunActivitySchema,
});
export const BotResponseSchema = z.object({ bot: BotRecordSchema });
export const BotsResponseSchema = z.object({ bots: z.array(BotOverviewSchema) });
export type CreateBotBody = z.infer<typeof CreateBotBodySchema>;
export type UpdateBotBody = z.infer<typeof UpdateBotBodySchema>;
export type BotRecord = z.infer<typeof BotRecordSchema>;
export type BotOverview = z.infer<typeof BotOverviewSchema>;
