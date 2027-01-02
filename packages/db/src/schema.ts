import { DAILY_COST_LIMIT_USD_MAX, DAILY_COST_LIMIT_USD_MIN, DAILY_TOKEN_LIMIT_MAX, TASK_STATES, TASK_SOURCES, TASK_UPDATE_KINDS, TASK_CONTINUATION_LIMIT, TASK_CONTINUE_NEXT_LIMIT, TASK_NO_PROGRESS_LIMIT, type ComputerResource, type ComputerSessionLane, type Task, type MobilePushKind } from "@ownbot/contracts";
import { ARTIFACT_MEDIA_TYPES, CHAT_QUEUE_REASONS, CHAT_QUEUE_STATUSES, CHAT_UPLOAD_OPERATION_PREFIX, type Attachment, type ChatQueueReason, type ChatQueueStatus } from "@ownbot/contracts";
import { type SQL, sql } from "drizzle-orm";
import type { UserComputerSystemInfo } from "@ownbot/contracts";
import { DEV_USER_ID } from "./dev-identity.ts";
import { SKILL_MAX_BYTES, type SkillApprovalPreview, type SkillFiles, type SkillGithubSource, type SkillSource } from "@ownbot/contracts";
import { DEFAULT_SKILL_LEARNING_MODE, SKILL_LEARNING_MODES, SKILL_QUESTION_STATUSES, type LearnedSkillDraft, type SkillLearningMode, type SkillQuestion } from "@ownbot/contracts";
import { TEACH_MAX_RECORDING_BYTES, type DraftSkill, type TeachRecording } from "@ownbot/contracts";
import {
  BOT_MEMORY_INCLUSIONS, BOT_MEMORY_LIMIT_DEFAULT, BOT_MEMORY_LIMIT_MAX, BOT_MEMORY_LIMIT_MIN, BOT_MEMORY_MAX_CHARACTERS,
  BOT_MEMORY_ORIGINS, BOT_MEMORY_SITE_MAX_LENGTH, MEMORY_EMBEDDING_MAX_DIMENSION, type BotMemoryInclusion, type BotMemoryOrigin, type MemoryContext,
  DEFAULT_MEMORY_REVIEW_INTERVAL, MEMORY_REVIEW_INTERVALS, type MemoryReviewInterval,
} from "@ownbot/contracts";
import { MESSAGING_MEMORY_MAX_CHARACTERS, type BotDeliveryDiscardReason, type MessagingConversationKind, type MessagingDeliveryStatus, type MessagingProvider } from "@ownbot/contracts";
import {
  BOT_MESSAGE_MAX_CHARACTERS,
  CHANNEL_AUTHOR_KINDS,
  CHANNEL_MESSAGE_KINDS,
  CHANNEL_INSTRUCTIONS_MAX_LENGTH, CHANNEL_MEMORY_MAX_CHARACTERS,
  CHANNEL_TASK_KINDS,
  type ChannelMessageKind,
  type ChannelTaskKind,
  type ChannelRoutingState,
  CHANNEL_ROUTING_STATES,
  CHANNEL_MESSAGE_MAX_CHARACTERS,
  CHANNEL_NAME_MAX_LENGTH,
  CHANNEL_OPERATION_ID_MAX_LENGTH,
  CHANNEL_TASK_DISCARD_REASONS,
  CHANNEL_TASK_STATUSES,
  type ChannelAuthorKind,
  type ChannelTaskDiscardReason,
  type ChannelTaskStatus,
  AUDIT_DECISION_SOURCES,
  AUDIT_INITIATOR_KINDS,
  AUDIT_EVENT_TYPES,
  AUTH_AUDIT_EVENT_TYPES,
  type ActionIntent,
  type AuditDecisionSource,
  type AuditInitiatorKind,
  type AuditEventType,
  type AuditTarget,
  type BotAccessLevel,
  type AvatarConfig,
  ProviderIdSchema,
  OwnerGatewayProviderSchema,
  ModelGatewayProviderSchema,
  PersonalGatewayProviderSchema,
  OwnerSubscriptionProviderSchema,
  ProviderNativeToolModeSchema,
  SHARED_CLI_PROVIDERS,
  type ProviderId,
  type OwnerGatewayProvider,
  type ModelGatewayProvider,
  type ModelGatewayMode,
  type OwnerProviderMode,
  DEFAULT_BOT_COLOR,
  EFFECT_STATUSES,
  type EffectStatus,
  INITIATOR_KINDS,
  INTERRUPT_DECISIONS,
  INTERRUPT_KINDS,
  INTERRUPT_ORIGINS,
  INTERRUPT_STATUSES,
  type InterruptDecision,
  type InterruptQuestionAnswer,
  type InterruptQuestions,
  type ConfirmBlock,
  type InterruptKind,
  type InterruptOriginKind,
  type InterruptStatus,
  type ApiKeyAuth,
  type ProtectedSecretPrompt,
  type InitiatorKind,
  CONNECTION_STATUSES,
  CONNECTOR_IDS,
  type ConnectionStatus,
  type ConnectorId,
  MCP_TRANSPORTS,
  type McpTransport,
  COMPUTER_PROVIDER_KINDS,
  COMPUTER_STATES,
  SANDBOX_EGRESS_MAX_HOSTS,
  type ComputerProviderKind,
  type ComputerState,
  BOTLESS_AUDIT_EVENT_TYPES,
  USER_COMPUTER_LIFECYCLE_EVENTS,
  BOUNDARY_EXPRESSION_MAX_LENGTH,
  BOUNDARY_LABEL_MAX_LENGTH,
  BOUNDARY_MODES,
  type BoundaryMode,
  AUDIT_DECISIONS,
  POLICY_EFFECTS,
  SANDBOX_COMMAND_POLICIES,
  type SandboxCommandPolicy,
  type AuditDecision,
  type PolicyEffect,
  RUN_STATUSES,
  RUNTIME_KINDS,
  type RunStatus,
  type RuntimeKind,
  type ScheduleTrigger,
  ROUTINE_PAUSE_REASONS,
  type RoutinePauseReason,
  type ThinkingLevel,
  ThinkingLevelSchema,
  type RoutineHookPayload,
  THREAD_TITLE_SOURCES,
  USER_ROLES,
  type UserRole,
  type ThreadTitleSource,
} from "@ownbot/contracts";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

/**
 * A person created at first sign-in through better-auth, or the fixed development user in
 * OWNBOT_SINGLE_USER mode. The columns after created_at implement better-auth's user model.
 * With generateId set to "uuid", PostgreSQL supplies the ID via gen_random_uuid().
 */
export const users = pgTable("users", {
  timezone: text("timezone"),
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  name: text("name"),
  image: text("image"),
  emailVerified: boolean("email_verified").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  lastSignedInAt: timestamp("last_signed_in_at", { withTimezone: true }),
  authEpoch: integer("auth_epoch").notNull().default(0),
  memberWebAccessOverride: boolean("member_web_access_override"),
});

/** Credential bytes live exclusively in the gateway's encrypted blob store. */
export const gatewayProviderAccounts = pgTable("gateway_provider_accounts", {
  deployment: text("deployment").notNull(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider", { enum: ModelGatewayProviderSchema.options }).notNull(),
  status: text("status", { enum: ["connecting", "ready", "needs_reconnect"] }).notNull(),
  blobId: uuid("blob_id").unique(),
  generation: integer("generation").notNull().default(0),
  revision: integer("revision").notNull().default(0),
  attemptId: uuid("attempt_id").unique(),
  attemptKind: text("attempt_kind", { enum: ["replace", "refresh"] }),
  attemptExpiresAt: timestamp("attempt_expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.userId, t.provider, t.deployment] }),
  check("gateway_provider_accounts_status", sql`${t.status} in ('connecting', 'ready', 'needs_reconnect') and (${t.status} <> 'ready' or ${t.blobId} is not null)`),
  check("gateway_provider_accounts_attempt", sql`(${t.attemptId} is null and ${t.attemptKind} is null and ${t.attemptExpiresAt} is null)
    or (${t.attemptId} is not null and ${t.attemptKind} is not null and ${t.attemptKind} in ('replace', 'refresh') and ${t.attemptExpiresAt} is not null)`),
  check("gateway_provider_accounts_generation", sql`${t.generation} >= ${t.revision} and ${t.revision} >= 0`),
]);

export const gatewaySignInFlows = pgTable("gateway_sign_in_flows", {
  deployment: text("deployment").notNull(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider", { enum: PersonalGatewayProviderSchema.options }).notNull(),
  id: uuid("id").notNull().unique(),
  session: text("session").notNull(),
  kind: text("kind", { enum: ["device", "claude_setup_token", "mistral_api_key", "api_key"] }).notNull(),
  status: text("status", { enum: ["starting", "connecting", "answered", "ready"] }).notNull(),
  generation: integer("generation").notNull(),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
  intervalMs: bigint("interval_ms", { mode: "number" }),
  nextPollAt: bigint("next_poll_at", { mode: "number" }),
  deviceSecret: text("device_secret"),
  keyId: uuid("key_id"),
  leaseId: uuid("lease_id"),
  leaseUntil: bigint("lease_until", { mode: "number" }),
}, (t) => [
  primaryKey({ columns: [t.userId, t.provider, t.deployment] }),
  index("gateway_sign_in_flows_expiry_idx").on(t.deployment, t.expiresAt),
]);

/** Register each blob before any file is written. A live pointer defers cleanup. */
export const gatewayAccountBlobCleanup = pgTable("gateway_account_blob_cleanup", {
  blobId: uuid("blob_id").primaryKey(),
  deployment: text("deployment").notNull(),
  userId: uuid("user_id").notNull(),
  provider: text("provider", { enum: ModelGatewayProviderSchema.options }).notNull(),
  liveBlobId: uuid("live_blob_id").references(() => gatewayProviderAccounts.blobId, { onDelete: "set null", onUpdate: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("gateway_account_blob_cleanup_live", sql`${t.liveBlobId} is null or ${t.liveBlobId} = ${t.blobId}`),
  index("gateway_account_blob_cleanup_live_idx").on(t.liveBlobId),
  index("gateway_account_blob_cleanup_pending_idx").on(t.deployment, t.blobId).where(sql`${t.liveBlobId} is null`),
]);

/** Provider credentials live in the supervisor's home store. */
export const providerAccounts = pgTable("provider_accounts", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider", { enum: ProviderIdSchema.options }).notNull(),
  homeRef: uuid("home_ref").notNull().unique(),
  homeGeneration: integer("home_generation").notNull(),
  revision: integer("revision").notNull(),
  state: text("state", { enum: ["signed_out", "connecting", "ready"] }).notNull(),
  writer: uuid("writer"),
  writerExpiresAt: timestamp("writer_expires_at", { withTimezone: true }),
}, (t) => [
  primaryKey({ columns: [t.userId, t.provider] }),
  check("provider_accounts_generation", sql`${t.homeGeneration} > 0 and ${t.revision} > 0`),
  check("provider_accounts_state", sql`${t.state} in ('signed_out', 'connecting', 'ready')`),
  check("provider_accounts_writer", sql`(${t.writer} is null) = (${t.writerExpiresAt} is null)`),
]);

export const providerLoginFlows = pgTable("provider_login_flows", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull(),
  provider: text("provider", { enum: ProviderIdSchema.options }).notNull(),
  credentialId: text("credential_id").notNull(),
  homeGeneration: integer("home_generation").notNull(),
  accountRevision: integer("account_revision").notNull(),
  answeredAt: timestamp("answered_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (t) => [
  foreignKey({ columns: [t.userId, t.provider], foreignColumns: [providerAccounts.userId, providerAccounts.provider] }).onDelete("cascade"),
  unique("provider_login_flows_account").on(t.userId, t.provider),
]);

/**
 * better-auth's sessions: an opaque token in an HttpOnly cookie, looked up on every request (no
 * cookie cache, so deleting the row signs the person out at once: sign-out, revoke).
 */
export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    authEpoch: integer("auth_epoch").notNull().default(0),
    deviceId: uuid("device_id").references(() => hostDeviceKeys.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("sessions_user_id_idx").on(table.userId), index("sessions_device_id_idx").on(table.deviceId)],
);

/** better-auth's accounts: one per (identity provider, subject) a person signed in with. Never a password. */
export const accounts = pgTable(
  "accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("accounts_provider_account_idx").on(table.providerId, table.accountId),
    index("accounts_user_id_idx").on(table.userId),
    uniqueIndex("accounts_one_local_owner_identity").on(table.userId)
      .where(sql`${table.userId} = ${sql.raw(`'${DEV_USER_ID}'::uuid`)}`),
  ],
);

/** better-auth's short-lived values (OAuth state and PKCE verifier between redirect and callback). */
export const verifications = pgTable(
  "verifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("verifications_identifier_idx").on(table.identifier)],
);

/** Better Auth's per-path and per-client counters, shared by API processes. */
export const rateLimits = pgTable("auth_rate_limits", {
  id: uuid("id").primaryKey().defaultRandom(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: bigint("last_request", { mode: "number" }).notNull(),
}, (table) => [index("auth_rate_limits_last_request_idx").on(table.lastRequest)]);

/** One role per admitted person, and one owner for this host. */
export const userRoles = pgTable(
  "user_roles",
  {
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    role: text("role").$type<UserRole>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: "user_roles_pk", columns: [table.userId, table.role] }),
    unique("user_roles_one_per_person").on(table.userId),
    uniqueIndex("user_roles_one_host_owner").on(table.role).where(sql`${table.role} = 'owner'`),
    check("user_roles_role_check", oneOf(table.role, USER_ROLES)),
  ],
);

export const hostInvitations = pgTable("host_invitations", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull(),
  role: text("role").$type<Exclude<UserRole, "owner">>().notNull(),
  codeHash: text("code_hash").notNull().unique(),
  createdBy: uuid("created_by").notNull().references(() => users.id),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, (table) => [
  index("host_invitations_email_idx").on(table.email),
  check("host_invitations_role_check", oneOf(table.role, ["admin", "member"])),
]);

export const hostDeviceKeys = pgTable("host_device_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  keyHash: text("key_hash").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (table) => [index("host_device_keys_user_idx").on(table.userId)]);

export const desktopSessionCodes = pgTable("desktop_session_codes", {
  codeHash: text("code_hash").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  deviceId: uuid("device_id").notNull().references(() => hostDeviceKeys.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (table) => [
  index("desktop_session_codes_expiry_idx").on(table.expiresAt),
  index("desktop_session_codes_device_idx").on(table.deviceId),
]);

export const mobileSignInRequests = pgTable("mobile_sign_in_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  verifierHash: text("verifier_hash").notNull(),
  codeHash: text("code_hash").unique(),
  // Keep the approval's identity even if the session or user is removed before exchange.
  approvedUserId: uuid("approved_user_id"),
  approvedSessionId: uuid("approved_session_id"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (table) => [index("mobile_sign_in_requests_expiry_idx").on(table.expiresAt)]);

export const mobilePushTokens = pgTable("mobile_push_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  deviceId: uuid("device_id").notNull().unique().references(() => hostDeviceKeys.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  androidHeadless: boolean("android_headless").notNull().default(false),
  messages: boolean("messages").notNull().default(true),
  attention: boolean("attention").notNull().default(true),
  routines: boolean("routines").notNull().default(true),
});

export const mobilePushEvents = pgTable("mobile_push_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  threadId: uuid("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  subjectId: uuid("subject_id").notNull(),
  kind: text("kind").$type<MobilePushKind>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("mobile_push_event_subject_unique").on(table.threadId, table.kind, table.subjectId),
  index("mobile_push_event_user_created_idx").on(table.userId, table.createdAt),
]);

export const mobilePushDeliveries = pgTable("mobile_push_deliveries", {
  id: uuid("id").primaryKey().defaultRandom(),
  eventId: uuid("event_id").notNull().references(() => mobilePushEvents.id, { onDelete: "cascade" }),
  tokenId: uuid("token_id").notNull().references(() => mobilePushTokens.id, { onDelete: "cascade" }),
  attempts: integer("attempts").notNull().default(0),
  batchId: uuid("batch_id"),
  ticketId: text("ticket_id"),
}, (table) => [
  unique("mobile_push_delivery_event_token_unique").on(table.eventId, table.tokenId),
  index("mobile_push_delivery_token_idx").on(table.tokenId),
  index("mobile_push_delivery_batch_idx").on(table.batchId),
]);

export const hostBotGrants = pgTable("host_bot_grants", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  botId: uuid("bot_id").notNull().references(() => bots.id, { onDelete: "cascade" }),
  level: text("level").$type<Exclude<BotAccessLevel, "none">>().notNull().default("chat"),
}, (table) => [primaryKey({ columns: [table.userId, table.botId] }), check("host_bot_grants_level_check", oneOf(table.level, ["chat", "manage"]))]);

export const hostMemberProviders = pgTable("host_member_providers", {
  provider: text("provider").$type<ProviderId>().primaryKey(),
  enabledAt: timestamp("enabled_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [check("host_member_providers_provider_check", oneOf(table.provider, SHARED_CLI_PROVIDERS))]);

export const providerNativeToolSettings = pgTable("provider_native_tool_settings", {
  provider: text("provider", { enum: ProviderIdSchema.options }).primaryKey(),
  mode: text("mode", { enum: ProviderNativeToolModeSchema.options }).notNull(),
}, (table) => [
  check("provider_native_tool_settings_provider_check", oneOf(table.provider, ProviderIdSchema.options)),
  check("provider_native_tool_settings_mode_check", oneOf(table.mode, ProviderNativeToolModeSchema.options)),
]);

export const hostMcpGrants = pgTable("host_mcp_grants", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  serverId: uuid("server_id").notNull().references(() => mcpServers.id, { onDelete: "cascade" }),
}, (table) => [primaryKey({ columns: [table.userId, table.serverId] })]);

/**
 * Addresses an administrator removed (OpenBot revoked_access): refused at sign-in. Written with the
 * deletion of the person's sessions in one transaction. revoked_by is not a foreign key: an
 * administrator may be removed later too.
 */
export const revokedAccess = pgTable("revoked_access", {
  email: text("email").primaryKey(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }).notNull().defaultNow(),
  revokedBy: uuid("revoked_by").notNull(),
});

export const bots = pgTable(
  "bots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    memberPrivate: boolean("member_private").notNull().default(false),
    memberEdited: boolean("member_edited").notNull().default(false),
    title: text("title").notNull().default(""),
    description: text("description").notNull().default(""),
    // System prompt sent to the model; empty means no system message.
    instructions: text("instructions").notNull().default(""),
    // The palette change preserves existing colours, including the old #6b7280 default.
    color: text("color").notNull().default(DEFAULT_BOT_COLOR),
    // Resolved avatar parts (AvatarConfigSchema); null → derived from the bot id (resolveAvatar).
    avatar: jsonb("avatar").$type<AvatarConfig>(),
    // null uses the default for the selected runtime. Remote runtimes pick their own model.
    modelId: text("model_id"),
    thinkingLevel: text("thinking_level").$type<ThinkingLevel>(),
    richUi: text("rich_ui").$type<"auto" | "off">().notNull().default("auto"),
    remoteFilesInPages: boolean("remote_files_in_pages").notNull().default(true),
    reasoningDisplay: text("reasoning_display").$type<"on" | "off">().notNull().default("on"),
    /** null follows the host default (DEFAULT_BUSY_MESSAGE_MODE). */
    busyMessageMode: text("busy_message_mode").$type<"queue" | "steer">(),
    voice: text("voice"),
    // What runs the bot's turns (RUNTIME_KINDS); a remote runtime dials runtime_endpoint_url, a
    // normalized URL that passed checkRemoteAgentEndpoint (checked again on dial).
    runtimeKind: text("runtime_kind").$type<RuntimeKind>().notNull().default("cli"),
    runtimeEndpointUrl: text("runtime_endpoint_url"),
    // The owner's secret (secrets) sent on runtime_secret_header to the endpoint, set with the
    // endpoint: a runtime change that does not name it again clears it.
    runtimeSecretId: uuid("runtime_secret_id"),
    runtimeSecretHeader: text("runtime_secret_header"),
    remoteSurfaceEpoch: bigint("remote_surface_epoch", { mode: "number" }).notNull().default(0),
    provider: text("provider").$type<ProviderId>(),
    webAccess: boolean("web_access").notNull().default(true),
    pinned: boolean("pinned").notNull().default(false),
    position: integer("position").notNull().default(0),
    // How many memories the bot keeps (bot_memories).
    memoryLimit: integer("memory_limit").notNull().default(BOT_MEMORY_LIMIT_DEFAULT),
    memoryReviewInterval: integer("memory_review_interval").$type<MemoryReviewInterval>().notNull().default(DEFAULT_MEMORY_REVIEW_INTERVAL),
    memoryClearVersion: bigint("memory_clear_version", { mode: "number" }).notNull().default(0),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("bots_user_id_idx").on(table.userId),
    // Target of threads' (bot_id, user_id) foreign key.
    unique("bots_id_user_id_unique").on(table.id, table.userId),
    check("bots_runtime_kind_check", oneOf(table.runtimeKind, RUNTIME_KINDS)),
    check("bots_thinking_level_check", oneOf(table.thinkingLevel, ThinkingLevelSchema.options)),
    check("bots_rich_ui_check", oneOf(table.richUi, ["auto", "off"])),
    check("bots_reasoning_display_check", oneOf(table.reasoningDisplay, ["on", "off"])),
    check("bots_busy_message_mode_check", sql`${table.busyMessageMode} is null or ${oneOf(table.busyMessageMode, ["queue", "steer"])}`),
    check("bots_runtime_endpoint_check", sql`(${table.runtimeKind} = 'agui_remote') = (${table.runtimeEndpointUrl} is not null)`),
    check("bots_runtime_secret_pair_check", sql`(${table.runtimeSecretId} is null) = (${table.runtimeSecretHeader} is null)`),
    check("bots_runtime_secret_remote_check", sql`${table.runtimeSecretId} is null or ${table.runtimeKind} = 'agui_remote'`),
    foreignKey({
      name: "bots_runtime_secret_user_fk",
      columns: [table.runtimeSecretId, table.userId],
      foreignColumns: [secrets.id, secrets.userId],
    }).onDelete("no action"),
    index("bots_runtime_secret_id_idx").on(table.runtimeSecretId),
    check("bots_provider_runtime_check", sql`(${table.runtimeKind} = 'cli') or ${table.provider} is null`),
    check("bots_provider_id_check", oneOf(table.provider, ProviderIdSchema.options)),
    check("bots_memory_limit_check", sql`${table.memoryLimit} between ${sql.raw(String(BOT_MEMORY_LIMIT_MIN))} and ${sql.raw(String(BOT_MEMORY_LIMIT_MAX))}`),
    check("bots_memory_review_interval_check", sql`${table.memoryReviewInterval} in (${sql.raw(MEMORY_REVIEW_INTERVALS.join(", "))})`),
  ],
);

export const memberRequestLimits = pgTable("member_request_limits", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  policy: text("policy").notNull(),
  count: integer("count").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (table) => [primaryKey({ columns: [table.userId, table.policy] })]);

export const memberStreamLeases = pgTable("member_stream_leases", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  pool: text("pool").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (table) => [index("member_stream_leases_pool_idx").on(table.userId, table.pool, table.expiresAt)]);

export const userComputers = pgTable("user_computers", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  deviceId: uuid("device_id").notNull().unique().references(() => hostDeviceKeys.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  platform: text("platform").notNull(),
  appVersion: text("app_version").notNull(),
  systemInfo: jsonb("system_info").$type<UserComputerSystemInfo>(),
  enabled: boolean("enabled").notNull().default(false),
  apiInstanceId: uuid("api_instance_id"),
  connectionId: uuid("connection_id"),
  forwardOrigin: text("forward_origin"),
  lastConnectedAt: timestamp("last_connected_at", { withTimezone: true }),
  presenceUntil: timestamp("presence_until", { withTimezone: true }),
}, (table) => [index("user_computers_user_idx").on(table.userId)]);

export const userComputerGrants = pgTable("user_computer_grants", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  botId: uuid("bot_id").notNull().references(() => bots.id, { onDelete: "cascade" }),
  runWithoutAsking: boolean("run_without_asking").notNull().default(false),
}, (table) => [primaryKey({ columns: [table.userId, table.botId] })]);

export const threads = pgTable(
  "threads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The thread belongs to its actor. The bot can be shared with that actor.
    botId: uuid("bot_id").notNull().references(() => bots.id),
    title: text("title"),
    // Who set the title (THREAD_TITLE_SOURCES); only "first_message" may be replaced by a generated one.
    titleSource: text("title_source").$type<ThreadTitleSource>(),
    headMessageId: text("head_message_id"),
    // The bot's saved-memory block its CLI session holds: the next turn sends only
    // what changed. Null: the next turn sends the whole block (a new chat, or a turn that failed).
    memoryDelivered: jsonb("memory_delivered").$type<MemoryContext>(),
    contextCompaction: jsonb("context_compaction").$type<import("@ownbot/contracts").ContextCompactionState>(),
    resetSeq: bigint("reset_seq", { mode: "number" }).notNull().default(0),
    readSeq: bigint("read_seq", { mode: "number" }).notNull().default(0),
    replySeq: bigint("reply_seq", { mode: "number" }).notNull().default(0),
    manualUnreadSeq: bigint("manual_unread_seq", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    // When the chat last changed for the chat list: its record (title, activity, archive, read state) or whether
    // the actor may see it. The threads_changed_at trigger keeps it for the record; access changes set it.
    // Incremental sync reads it, so a change that is not activity never reorders chats by updated_at.
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("threads_user_id_idx").on(table.userId),
    index("threads_bot_id_idx").on(table.botId),
    // The chat sidebar (listThreadsForUser): one user's non-archived chats, newest activity first, keyset by
    // (updated_at, id). NULLS FIRST matches the query's ORDER BY ... DESC; drizzle's default NULLS LAST is not used.
    index("threads_user_id_updated_at_idx").on(table.userId, table.updatedAt.desc().nullsFirst(), table.id.desc().nullsFirst()).where(sql`${table.archivedAt} is null`),
    // Incremental inbox sync, keyset by (changed_at, id); it also returns archived and hidden chats so clients remove them.
    index("threads_user_id_sync_idx").on(table.userId, table.changedAt.desc().nullsFirst(), table.id.desc().nullsFirst()),
    index("threads_user_bot_unread_idx").on(table.userId, table.botId).where(sql`${table.archivedAt} is null
      and greatest(${table.replySeq}, ${table.manualUnreadSeq}) > greatest(${table.readSeq}, ${table.resetSeq})`),
    unique("threads_id_user_bot_unique").on(table.id, table.userId, table.botId),
    unique("threads_id_user_unique").on(table.id, table.userId),
    check("threads_title_source_check", oneOf(table.titleSource, THREAD_TITLE_SOURCES)),
    // A title always has a source, and a source a title.
    check("threads_title_has_source_check", sql`(${table.title} is null) = (${table.titleSource} is null)`),
    foreignKey({
      name: "threads_head_message_id_thread_id_fk",
      columns: [table.headMessageId, table.id],
      foreignColumns: [messages.id, messages.threadId],
    }),
  ],
);

export const memberWebAccessSettings = pgTable("member_web_access_settings", {
  singleton: boolean("singleton").primaryKey().default(true),
  allowed: boolean("allowed").notNull().default(false),
}, (table) => [check("member_web_access_settings_singleton", sql`${table.singleton}`)]);

export const skillLearningSettings = pgTable("skill_learning_settings", {
  singleton: boolean("singleton").primaryKey().default(true),
  mode: text("mode").$type<SkillLearningMode>().notNull().default(DEFAULT_SKILL_LEARNING_MODE),
}, (table) => [
  check("skill_learning_singleton", sql`${table.singleton}`),
  check("skill_learning_mode", oneOf(table.mode, SKILL_LEARNING_MODES)),
]);

export const skillQuestions = pgTable("skill_questions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  threadId: uuid("thread_id").notNull(),
  botId: uuid("bot_id").notNull(),
  key: text("dedupe_key").notNull(),
  kind: text("kind").$type<SkillQuestion["kind"]>().notNull(),
  draft: jsonb("draft").$type<LearnedSkillDraft>().notNull(),
  status: text("status").$type<SkillQuestion["status"]>().notNull().default("pending"),
  targetSkillId: uuid("target_skill_id"),
  targetRevisionId: uuid("target_revision_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ name: "skill_question_thread_scope_fk", columns: [table.threadId, table.userId, table.botId],
    foreignColumns: [threads.id, threads.userId, threads.botId] }).onDelete("cascade"),
  unique("skill_question_dedupe").on(table.userId, table.botId, table.key),
  index("skill_question_thread_idx").on(table.userId, table.threadId, table.createdAt.desc()),
  check("skill_question_status", oneOf(table.status, SKILL_QUESTION_STATUSES)),
  check("skill_question_target", sql`(${table.kind} = 'create' and ${table.targetSkillId} is null and ${table.targetRevisionId} is null)
    or (${table.kind} = 'update' and ${table.targetSkillId} is not null and ${table.targetRevisionId} is not null)`),
  check("skill_question_draft_size", sql`octet_length(${table.draft}::text) <= 16384`),
]);

/** A context with a review checkpoint. A row older than threads.resetSeq awaits review after a clear. */
export const memoryReviewContexts = pgTable("memory_review_contexts", {
  threadId: uuid("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  contextSeq: bigint("context_seq", { mode: "number" }).notNull(),
  throughSeq: bigint("through_seq", { mode: "number" }).notNull(),
  lastTurnSeq: bigint("last_turn_seq", { mode: "number" }).notNull(),
  lastRunId: uuid("last_run_id").notNull(),
  lastTurnAt: timestamp("last_turn_at", { withTimezone: true }).notNull(),
  turns: integer("turns").notNull(),
}, (table) => [primaryKey({ columns: [table.threadId, table.contextSeq] })]);

/**
 * The searchable text of a message's content, NFC-normalized so decomposed input (e.g. "a" +
 * U+0300) matches the precomposed form. Same shapes as messageText() in apps/server: a JSON
 * string, or an object with a string `text`. Rich UI anchors use their text summaries.
 */
export function messageSearchText(content: AnyPgColumn): SQL {
  return sql`normalize(coalesce(case jsonb_typeof(${content}) when 'string' then ${content} #>> '{}'
    else coalesce(nullif(${content} ->> 'text', ''), ${content} #>> '{surfaces,0,summary}') end, ''), NFC)`;
}

/** The conversation itself, for searches and review requests sent to a model. */
export function messageConversationText(content: AnyPgColumn): SQL {
  return sql`normalize(coalesce(case jsonb_typeof(${content}) when 'string' then ${content} #>> '{}' else ${content} ->> 'text' end, ''), NFC)`;
}

/** False for a setup message OwnBot wrote for a bot (content.setup, message-content.ts): never shown or searched. */
export function notSetupMessage(content: AnyPgColumn): SQL {
  return sql`(${content} ->> 'setup') is distinct from 'true'`;
}

/**
 * The full-text document of a message. 'simple' only lowercases and splits on word boundaries:
 * there is no Vietnamese stemmer. The search query must use this exact expression to hit the
 * GIN index messages_search_idx.
 */
export function messageSearchVector(content: AnyPgColumn): SQL {
  return sql`to_tsvector('simple'::regconfig, ${messageSearchText(content)})`;
}

export const messages = pgTable(
  "messages",
  {
    id: text("id").notNull(),
    threadId: uuid("thread_id")
      .notNull()
      .references((): AnyPgColumn => threads.id, { onDelete: "cascade" }),
    parentId: text("parent_id"),
    role: text("role").notNull(),
    content: jsonb("content").notNull(),
    runId: uuid("run_id"),
    contextSeq: bigint("context_seq", { mode: "number" }).notNull().default(0),
    remoteSurfaceKey: text("remote_surface_key"),
    remoteSurfaceWireId: text("remote_surface_wire_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.threadId, table.id] }),
    index("messages_thread_id_created_at_idx").on(table.threadId, table.createdAt),
    unique("messages_remote_surface_key_unique").on(table.threadId, table.contextSeq, table.remoteSurfaceKey),
    index("messages_search_idx").using("gin", messageSearchVector(table.content)),
    foreignKey({
      name: "messages_parent_id_thread_id_fk",
      columns: [table.parentId, table.threadId],
      foreignColumns: [table.id, table.threadId],
    }),
  ],
);

/**
 * One row per (message, user, emoji). User state that events cannot rebuild: the composite FK
 * cascades from messages, so a projection rebuild must never delete existing message rows.
 */
export const messageReactions = pgTable(
  "message_reactions",
  {
    threadId: uuid("thread_id").notNull(),
    // Message ids are only unique within a thread, hence the FK on (message_id, thread_id).
    messageId: text("message_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emoji: text("emoji").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.threadId, table.messageId, table.userId, table.emoji] }),
    foreignKey({
      name: "message_reactions_message_id_thread_id_fk",
      columns: [table.messageId, table.threadId],
      foreignColumns: [messages.id, messages.threadId],
    }).onDelete("cascade"),
    index("message_reactions_user_id_idx").on(table.userId),
  ],
);

export const events = pgTable(
  "events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    runId: uuid("run_id"),
    type: text("type").notNull(),
    payload: jsonb("payload"),
    seq: bigint("seq", { mode: "number" }).notNull(),
    // Identity and split point of the preceding text delta folded into this row.
    compactedTextHead: jsonb("compacted_text_head").$type<{ id: string; createdAt: string; length: number }>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("events_thread_id_seq_unique").on(table.threadId, table.seq),
    // A run's rows for replay, recovery, and projection catch-up (logRunEvents).
    index("events_thread_id_run_id_idx").on(table.threadId, table.runId, table.seq),
    // Opening a chat reads its named custom events (compaction markers, task reports, routine and
    // memory changes). Without this, a long chat scans its whole event log on every open.
    index("events_thread_custom_name_idx").on(table.threadId, sql`(${table.payload} ->> 'name')`, table.seq)
      .where(sql`${table.type} = 'CUSTOM'`),
  ],
);

/** Task reports the bot has not told the person about. The turn that takes one removes its row. */
export const pendingTaskReports = pgTable("pending_task_reports", {
  eventId: uuid("event_id").primaryKey().references(() => events.id, { onDelete: "cascade" }),
  threadId: uuid("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
}, (table) => [index("pending_task_reports_thread_id_idx").on(table.threadId)]);

/** The partial unique index holding at most one running run per thread. */
export const RUNS_ONE_RUNNING_PER_THREAD = "runs_one_running_per_thread";

export const routineTasks = pgTable("routine_tasks", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  botId: uuid("bot_id").notNull(),
  threadId: uuid("thread_id").notNull(),
  // The routine that made the task, same user. Deleting the routine clears it (deleteSchedule): a
  // finished task outlives its routine as history.
  scheduleId: uuid("schedule_id"),
  prompt: text("prompt").notNull(),
  modelId: text("model_id"),
  thinkingLevel: text("thinking_level").$type<ThinkingLevel>(),
  untrustedPayload: jsonb("untrusted_payload").$type<RoutineHookPayload>(),
  status: text("status").notNull().default("queued"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("routine_tasks_id_thread_unique").on(table.id, table.threadId),
  check("routine_tasks_status_check", sql`${table.status} in ('queued', 'running', 'finished')`),
  // A webhook body is at most 64 KiB; as base64 in JSON it stays under 96 KiB.
  check("routine_tasks_untrusted_payload_size_check", sql`${table.untrustedPayload} is null or octet_length(${table.untrustedPayload}::text) <= 98304`),
  foreignKey({ name: "routine_tasks_thread_user_bot_fk", columns: [table.threadId, table.userId, table.botId], foreignColumns: [threads.id, threads.userId, threads.botId] }).onDelete("cascade"),
  foreignKey({ name: "routine_tasks_schedule_user_fk", columns: [table.scheduleId, table.userId], foreignColumns: [schedules.id, schedules.userId] }),
]);

export const runs = pgTable(
  "runs",
  {
    id: uuid("id").notNull().defaultRandom(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    // Changes only through transitionRun (compare-and-set on the @ownbot/core state machine).
    status: text("status").$type<RunStatus>().notNull(),
    initiator: text("initiator").$type<InitiatorKind>().notNull().default("person"),
    taskId: uuid("task_id"),
    routineOutcome: jsonb("routine_outcome").$type<import("@ownbot/contracts").RoutineOutcome>(),
    retryOfRunId: uuid("retry_of_run_id"),
    leaseOwner: uuid("lease_owner"),
    executionIntent: jsonb("execution_intent").$type<import("@ownbot/contracts").ExecutionIntent>(),
    directDispatch: boolean("direct_dispatch").notNull().default(false),
    // Only a claim that follows the runtime start protocol may replay its admission frames.
    executionSetupFence: bigint("execution_setup_fence", { mode: "number" }),
    executionStartedAt: timestamp("execution_started_at", { withTimezone: true }),
    startupHostId: uuid("startup_host_id"),
    botMessage: jsonb("bot_message").$type<import("@ownbot/contracts").BotMessageOrigin>(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    leaseHeartbeatAt: timestamp("lease_heartbeat_at", { withTimezone: true }),
    leaseFence: bigint("lease_fence", { mode: "number" }).notNull().default(0),
    stopRequestedAt: timestamp("stop_requested_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.threadId, table.id] }),
    foreignKey({ name: "runs_task_thread_fk", columns: [table.taskId, table.threadId], foreignColumns: [routineTasks.id, routineTasks.threadId] }).onDelete("cascade"),
    // Opening or streaming a chat reads its open run and its latest run. Both stay one index probe
    // however many runs the chat has had.
    index("runs_thread_id_created_at_idx").on(table.threadId, table.createdAt, table.id),
    index("runs_thread_id_status_idx").on(table.threadId, table.status),
    index("runs_thread_id_finished_at_idx").on(table.threadId, table.finishedAt).where(sql`${table.finishedAt} is not null`),
    // At most one running run per thread: a second run on a busy thread fails its
    // insert with 23505 on this index (createRun -> ThreadBusyError).
    uniqueIndex(RUNS_ONE_RUNNING_PER_THREAD)
      .on(table.threadId)
      .where(sql`${table.status} = 'running'`),
    check(
      "runs_status_check",
      sql`${table.status} in (${sql.raw(RUN_STATUSES.map((status) => `'${status}'`).join(", "))})`,
    ),
    check("runs_initiator_check", oneOf(table.initiator, INITIATOR_KINDS)),
    check("runs_lease_check", sql`${table.leaseFence} >= 0 and ((${table.leaseOwner} is null) = (${table.leaseUntil} is null))`),
    index("runs_expired_lease_idx").on(table.leaseUntil).where(sql`${table.status} = 'running' and ${table.leaseOwner} is not null`),
    index("runs_startup_host_idx").on(table.startupHostId, table.leaseUntil).where(sql`${table.status} = 'running' and ${table.startupHostId} is not null`),
    index("runs_direct_queued_idx").on(table.createdAt, table.threadId, table.id).where(sql`${table.directDispatch} and ${table.status} = 'queued'`),
    index("runs_direct_running_idx").on(table.leaseUntil).where(sql`${table.directDispatch} and ${table.status} = 'running'`),
  ],
);

export const ownerProviderGrants = pgTable("owner_provider_grants", {
  ownerId: uuid("owner_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").$type<OwnerGatewayProvider>().notNull(),
  mode: text("mode").$type<OwnerProviderMode>().notNull(),
  revision: uuid("revision").notNull().defaultRandom(),
  termsVersion: integer("terms_version").notNull(),
  model: text("model"),
  dailyRunLimit: integer("daily_run_limit"),
  concurrentRunLimit: integer("concurrent_run_limit"),
  dailyTokenLimit: integer("daily_token_limit"),
  dailyCostLimitUsd: numeric("daily_cost_limit_usd", { mode: "number" }),
  grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.ownerId, table.userId, table.provider] }),
  check("owner_provider_grant_provider", oneOf(table.provider, OwnerGatewayProviderSchema.options)),
  check("owner_provider_grant_mode", sql`${table.mode} = 'owner_api_key' or (${table.mode} = 'owner_subscription' and ${oneOf(table.provider, OwnerSubscriptionProviderSchema.options)})`),
  check("owner_provider_grant_quota", sql`${table.dailyRunLimit} between 1 and 10000 and ${table.concurrentRunLimit} between 1 and 100`),
  check("owner_provider_grant_usage_quota", sql`${table.dailyTokenLimit} between 1 and ${sql.raw(String(DAILY_TOKEN_LIMIT_MAX))}
    and ${table.dailyCostLimitUsd} between ${sql.raw(String(DAILY_COST_LIMIT_USD_MIN))} and ${sql.raw(String(DAILY_COST_LIMIT_USD_MAX))}`),
]);

export const sharedProviderQuotas = pgTable("shared_provider_quotas", {
  ownerId: uuid("owner_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").$type<ModelGatewayProvider>().notNull(),
  dailyRunLimit: integer("daily_run_limit"),
  concurrentRunLimit: integer("concurrent_run_limit"),
  dailyTokenLimit: integer("daily_token_limit"),
  dailyCostLimitUsd: numeric("daily_cost_limit_usd", { mode: "number" }),
}, (table) => [
  primaryKey({ columns: [table.ownerId, table.userId, table.provider] }),
  check("shared_provider_quota_provider", oneOf(table.provider, SHARED_CLI_PROVIDERS)),
  check("shared_provider_quota_limits", sql`${table.dailyRunLimit} between 1 and 10000 and ${table.concurrentRunLimit} between 1 and 100`),
  check("shared_provider_usage_quota_limits", sql`${table.dailyTokenLimit} between 1 and ${sql.raw(String(DAILY_TOKEN_LIMIT_MAX))}
    and ${table.dailyCostLimitUsd} between ${sql.raw(String(DAILY_COST_LIMIT_USD_MIN))} and ${sql.raw(String(DAILY_COST_LIMIT_USD_MAX))}`),
]);

export const ownerProviderRuns = pgTable("owner_provider_runs", {
  threadId: uuid("thread_id").notNull(),
  runId: uuid("run_id").notNull(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  ownerId: uuid("owner_id").references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").$type<ModelGatewayProvider>().notNull(),
  mode: text("mode").$type<ModelGatewayMode>().notNull(),
  grantRevision: uuid("grant_revision"),
  credentialRevision: uuid("credential_revision").notNull(),
  admittedAt: timestamp("admitted_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.threadId, table.runId] }),
  foreignKey({ columns: [table.threadId, table.runId], foreignColumns: [runs.threadId, runs.id] }).onDelete("cascade"),
  index("owner_provider_runs_usage_idx").on(table.ownerId, table.userId, table.provider, table.mode, table.admittedAt),
]);

export const chatQueue = pgTable("chat_queue", {
  id: uuid("id").notNull(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  // Every read and write is scoped by user_id as well; the thread link keeps rows from outliving it.
  threadId: uuid("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  voice: boolean("voice"),
  attachments: jsonb("attachments").$type<Attachment[]>(),
  status: text("status").$type<ChatQueueStatus>().notNull(),
  position: integer("position").notNull(),
  reason: text("reason").$type<ChatQueueReason>(),
  runId: uuid("run_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.id] }),
  foreignKey({ name: "chat_queue_run_fk", columns: [table.threadId, table.runId], foreignColumns: [runs.threadId, runs.id] }).onDelete("cascade"),
  check("chat_queue_status_check", oneOf(table.status, CHAT_QUEUE_STATUSES)),
  check("chat_queue_reason_check", sql`${table.reason} is null or (${table.status} = 'queued' and ${oneOf(table.reason, CHAT_QUEUE_REASONS)})`),
  check("chat_queue_run_check", sql`(${table.runId} is not null) = (${table.status} in ('steering', 'steered', 'sent'))`),
  check("chat_queue_text_check", sql`char_length(${table.text}) <= ${sql.raw(String(BOT_MESSAGE_MAX_CHARACTERS))}
    and (char_length(${table.text}) > 0 or coalesce(jsonb_array_length(${table.attachments}), 0) > 0)`),
  index("chat_queue_pending_idx").on(table.userId, table.threadId, table.position).where(sql`${table.status} in ('queued', 'steering')`),
]);

export const backgroundJobs = pgTable("background_jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  threadId: uuid("thread_id").notNull(),
  runId: uuid("run_id").notNull(),
  kind: text("kind").notNull().default("run.continue"),
  leaseToken: uuid("lease_token"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  attempts: integer("attempts").notNull().default(0),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("background_jobs_run_kind_unique").on(table.threadId, table.runId, table.kind),
  foreignKey({ name: "background_jobs_run_fk", columns: [table.threadId, table.runId], foreignColumns: [runs.threadId, runs.id] }).onDelete("cascade"),
  check("background_jobs_kind_check", sql`${table.kind} = 'run.continue'`),
  // The worker's per-user claim of open jobs.
  index("background_jobs_user_finished_idx").on(table.userId, table.finishedAt),
]);

export const schedules = pgTable("schedules", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  botId: uuid("bot_id").notNull(),
  threadId: uuid("thread_id").notNull(),
  // A group routine posts its prompt to this group as a request for its bot.
  channelId: uuid("channel_id"),
  name: text("name").notNull().default("Routine"),
  cron: text("cron").notNull(),
  timezone: text("timezone").notNull(),
  triggers: jsonb("triggers").$type<ScheduleTrigger[]>(),
  modelId: text("model_id"),
  thinkingLevel: text("thinking_level").$type<ThinkingLevel>(),
  webhookEnabled: boolean("webhook_enabled").notNull().default(false),
  githubEnabled: boolean("github_enabled").notNull().default(false),
  messageProvider: text("message_provider").$type<MessagingProvider>(),
  notify: boolean("notify").notNull().default(true),
  accountFailures: integer("account_failures").notNull().default(0),
  notifyAfter: timestamp("notify_after", { withTimezone: true }).notNull().defaultNow(),
  notificationBindingIds: jsonb("notification_binding_ids").$type<string[]>().notNull().default([]),
  prompt: text("prompt").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  pauseReason: text("pause_reason").$type<RoutinePauseReason>(),
  nextRunAt: timestamp("next_run_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  // A name is unique among a bot's own routines, and among a group's routines.
  uniqueIndex("schedules_bot_name_unique").on(table.userId, table.botId, sql`lower(btrim(${table.name}))`).where(sql`${table.channelId} is null`),
  uniqueIndex("schedules_channel_name_unique").on(table.channelId, sql`lower(btrim(${table.name}))`).where(sql`${table.channelId} is not null`),
  unique("schedules_id_user_unique").on(table.id, table.userId),
  // The worker's per-user scan of due routines.
  index("schedules_due_idx").on(table.userId, table.enabled, table.nextRunAt),
  foreignKey({ name: "schedules_thread_user_bot_fk", columns: [table.threadId, table.userId, table.botId], foreignColumns: [threads.id, threads.userId, threads.botId] }).onDelete("cascade"),
  foreignKey({ name: "schedules_channel_user_fk", columns: [table.channelId, table.userId], foreignColumns: [channels.id, channels.userId] }).onDelete("cascade"),
  check("schedules_message_provider_check", sql`${table.messageProvider} is null or ${table.messageProvider} in ('slack','teams')`),
  check("schedules_pause_reason_check", sql`${table.pauseReason} is null or (not ${table.enabled} and ${oneOf(table.pauseReason, ROUTINE_PAUSE_REASONS)})`),
]);

/**
 * A wait holds a private-chat request until the next matching routine run. When set,
 * `schedule_id` selects a single routine. Waking includes the stored request and note,
 * and closing the wait deletes its row.
 * The request is copied, so a wake still has it after the chat changed. `wake_run_id` is the last run
 * that woke it: while that run is queued or running, no other run takes the wait.
 */
export const botWaits = pgTable("bot_waits", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  botId: uuid("bot_id").notNull(),
  scheduleId: uuid("schedule_id").references(() => schedules.id, { onDelete: "set null" }),
  requestThreadId: uuid("request_thread_id").notNull(),
  requestText: text("request_text").notNull(),
  note: text("note").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  wokenAt: timestamp("woken_at", { withTimezone: true }),
  wakeThreadId: uuid("wake_thread_id"),
  wakeRunId: uuid("wake_run_id"),
}, (table) => [
  foreignKey({ name: "bot_waits_bot_user_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  index("bot_waits_user_bot_idx").on(table.userId, table.botId, table.createdAt),
  check("bot_waits_note_length_check", sql`char_length(${table.note}) between 1 and 2000`),
  check("bot_waits_request_length_check", sql`char_length(${table.requestText}) <= 16384`),
]);

export type ScheduleFireKind = "cron" | "once" | "webhook" | "manual";

export const scheduleFires = pgTable("schedule_fires", {
  id: uuid("id").primaryKey().defaultRandom(),
  scheduleId: uuid("schedule_id").notNull(),
  userId: uuid("user_id").notNull(),
  scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
  status: text("status").notNull().default("pending"),
  reason: text("reason"),
  /** Diagnostic occurrence history; all accepted runs wait for a busy thread. */
  kind: text("kind").$type<ScheduleFireKind>().notNull().default("cron"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  leaseToken: uuid("lease_token"),
  runId: uuid("run_id"),
  runThreadId: uuid("run_thread_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("schedule_fires_schedule_scheduled_unique").on(table.scheduleId, table.scheduledFor),
  foreignKey({ name: "schedule_fires_schedule_user_fk", columns: [table.scheduleId, table.userId], foreignColumns: [schedules.id, schedules.userId] }).onDelete("cascade"),
  foreignKey({ name: "schedule_fires_run_fk", columns: [table.runThreadId, table.runId], foreignColumns: [runs.threadId, runs.id] }).onDelete("set null"),
  check("schedule_fires_status_check", sql`${table.status} in ('pending', 'started', 'skipped', 'failed')`),
  check("schedule_fires_kind_check", sql`${table.kind} in ('cron', 'once', 'webhook', 'manual')`),
  // The worker's per-user claim of pending fires.
  index("schedule_fires_user_status_lease_idx").on(table.userId, table.status, table.leaseUntil),
]);

/** A bounded, resumable ledger of missed occurrences for one sweep. */
export const scheduleCoalesces = pgTable("schedule_coalesces", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  scheduleId: uuid("schedule_id").notNull(),
  cursor: timestamp("cursor", { withTimezone: true }).notNull(),
  until: timestamp("until", { withTimezone: true }).notNull(),
  cron: text("cron").notNull(),
  timezone: text("timezone").notNull(),
  triggers: jsonb("triggers").$type<ScheduleTrigger[]>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("schedule_coalesces_user_created_idx").on(table.userId, table.createdAt),
  foreignKey({ name: "schedule_coalesces_schedule_user_fk", columns: [table.scheduleId, table.userId], foreignColumns: [schedules.id, schedules.userId] }).onDelete("cascade"),
]);

export const botIntegrations = pgTable("bot_integrations", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  provider: text("provider").$type<"webhook" | "github" | "slack" | "teams">().notNull(),
  enabled: boolean("enabled").notNull().default(true),
  secretId: uuid("secret_id"),
  revision: integer("revision").notNull().default(1),
}, (table) => [
  unique("bot_integrations_id_user_unique").on(table.id, table.userId),
  unique("bot_integrations_id_user_bot_unique").on(table.id, table.userId, table.botId),
  unique("bot_integrations_bot_provider_unique").on(table.botId, table.provider),
  foreignKey({ name: "bot_integrations_bot_user_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  foreignKey({ name: "bot_integrations_secret_user_fk", columns: [table.secretId, table.userId], foreignColumns: [secrets.id, secrets.userId] }),
  check("bot_integrations_provider_check", sql`${table.provider} in ('webhook', 'github', 'slack', 'teams')`),
]);

export const botHookDeliveries = pgTable("bot_hook_deliveries", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  integrationId: uuid("integration_id").notNull(),
  revision: integer("revision").notNull(),
  fingerprint: text("fingerprint").notNull(),
  taskId: uuid("task_id"),
  routineIds: jsonb("routine_ids").$type<string[]>().notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("bot_hook_delivery_dedup").on(table.integrationId, table.revision, table.fingerprint, table.userId),
  unique("bot_hook_delivery_user_task_unique").on(table.userId, table.taskId),
  foreignKey({ name: "bot_hook_delivery_integration_fk", columns: [table.integrationId], foreignColumns: [botIntegrations.id] }).onDelete("cascade"),
]);

export const botHookRates = pgTable("bot_hook_rates", {
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  count: integer("count").notNull().default(0),
}, (table) => [
  primaryKey({ columns: [table.botId, table.windowStart] }),
  foreignKey({ name: "bot_hook_rates_bot_user_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
]);

export const messagingBindings = pgTable("messaging_bindings", {
  id: uuid("id").primaryKey().defaultRandom(), userId: uuid("user_id").notNull(), integrationId: uuid("integration_id").notNull(),
  workspaceId: text("workspace_id").notNull(), channelId: text("channel_id").notNull(), senderId: text("sender_id").notNull(),
  enabled: boolean("enabled").notNull().default(true), revision: integer("revision").notNull().default(1), replyEnabled: boolean("reply_enabled").notNull(),
}, (table) => [
  unique("messaging_bindings_id_user_unique").on(table.id, table.userId),
  unique("messaging_bindings_actor_unique").on(table.integrationId, table.workspaceId, table.channelId, table.senderId),
  foreignKey({ name: "messaging_bindings_integration_user_fk", columns: [table.integrationId, table.userId], foreignColumns: [botIntegrations.id, botIntegrations.userId] }).onDelete("cascade"),
]);

export const messagingConversations = pgTable("messaging_conversations", {
  id: uuid("id").primaryKey().defaultRandom(), userId: uuid("user_id").notNull(), integrationId: uuid("integration_id").notNull(), botId: uuid("bot_id").notNull(),
  workspaceId: text("workspace_id").notNull(), channelId: text("channel_id").notNull(), conversationId: text("conversation_id").notNull(), threadId: uuid("thread_id").notNull(),
  // Legacy conversations can contain multiple bindings and remain available as history.
  bindingId: uuid("binding_id"),
}, (table) => [
  unique("messaging_conversations_source_unique").on(table.integrationId, table.workspaceId, table.channelId, table.conversationId, table.bindingId).nullsNotDistinct(),
  foreignKey({ name: "messaging_conversations_binding_user_fk", columns: [table.bindingId, table.userId], foreignColumns: [messagingBindings.id, messagingBindings.userId] }).onDelete("cascade"),
  foreignKey({ name: "messaging_conversations_integration_context_fk", columns: [table.integrationId, table.userId, table.botId], foreignColumns: [botIntegrations.id, botIntegrations.userId, botIntegrations.botId] }).onDelete("cascade"),
  foreignKey({ name: "messaging_conversations_thread_context_fk", columns: [table.threadId, table.userId, table.botId], foreignColumns: [threads.id, threads.userId, threads.botId] }).onDelete("cascade"),
]);

export const messagingMemories = pgTable("messaging_memories", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  bindingId: uuid("binding_id").notNull(),
  text: text("text").notNull(),
  operationId: uuid("operation_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ name: "messaging_memories_binding_user_fk", columns: [table.bindingId, table.userId], foreignColumns: [messagingBindings.id, messagingBindings.userId] }).onDelete("cascade"),
  unique("messaging_memories_text_unique").on(table.userId, table.bindingId, table.text),
  unique("messaging_memories_operation_unique").on(table.userId, table.bindingId, table.operationId),
  check("messaging_memories_text_check", sql`btrim(${table.text}) <> '' and char_length(${table.text}) <= ${sql.raw(String(MESSAGING_MEMORY_MAX_CHARACTERS))}`),
]);

export const messagingInbound = pgTable("messaging_inbound", {
  id: uuid("id").primaryKey().defaultRandom(), userId: uuid("user_id").notNull(), integrationId: uuid("integration_id").notNull(), integrationRevision: integer("integration_revision").notNull(),
  bindingId: uuid("binding_id").notNull(), bindingRevision: integer("binding_revision").notNull(), provider: text("provider").$type<MessagingProvider>().notNull(),
  workspaceId: text("workspace_id").notNull(), channelId: text("channel_id").notNull(), senderId: text("sender_id").notNull(),
  eventId: text("event_id").notNull(), messageId: text("message_id").notNull(), conversationId: text("conversation_id").notNull(), serviceUrl: text("service_url"),
  conversationKind: text("conversation_kind").$type<MessagingConversationKind>(),
  routineIds: jsonb("routine_ids").$type<string[]>().notNull(),
  threadId: uuid("thread_id").notNull(), runId: uuid("run_id").notNull(), createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("messaging_inbound_id_user_unique").on(table.id, table.userId),
  unique("messaging_inbound_event_unique").on(table.integrationId, table.integrationRevision, table.eventId),
  unique("messaging_inbound_message_unique").on(table.integrationId, table.integrationRevision, table.workspaceId, table.channelId, table.messageId),
  foreignKey({ name: "messaging_inbound_binding_user_fk", columns: [table.bindingId, table.userId], foreignColumns: [messagingBindings.id, messagingBindings.userId] }).onDelete("cascade"),
  foreignKey({ name: "messaging_inbound_run_fk", columns: [table.threadId, table.runId], foreignColumns: [runs.threadId, runs.id] }).onDelete("cascade"),
  check("messaging_inbound_provider_check", sql`${table.provider} in ('slack', 'teams')`),
  check("messaging_inbound_conversation_kind_check", sql`${table.conversationKind} in ('channel', 'direct', 'unknown')`),
]);

export const messagingRunOrigins = pgTable("messaging_run_origins", {
  userId: uuid("user_id").notNull(), threadId: uuid("thread_id").notNull(), runId: uuid("run_id").notNull(), inboundId: uuid("inbound_id").notNull(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.threadId, table.runId] }),
  foreignKey({ name: "messaging_run_origins_inbound_user_fk", columns: [table.inboundId, table.userId], foreignColumns: [messagingInbound.id, messagingInbound.userId] }).onDelete("cascade"),
  foreignKey({ name: "messaging_run_origins_run_fk", columns: [table.threadId, table.runId], foreignColumns: [runs.threadId, runs.id] }).onDelete("cascade"),
]);

export const messagingDeliveries = pgTable("messaging_deliveries", {
  id: uuid("id").primaryKey().defaultRandom(), userId: uuid("user_id").notNull(), inboundId: uuid("inbound_id").notNull(),
  threadId: uuid("thread_id").notNull(), runId: uuid("run_id").notNull(), outcome: text("outcome").$type<RunStatus>().notNull(),
  text: text("text").notNull(), status: text("status").$type<MessagingDeliveryStatus>().notNull().default("pending"), attempts: integer("attempts").notNull().default(0),
  availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(), leaseToken: uuid("lease_token"), leaseUntil: timestamp("lease_until", { withTimezone: true }),
  auditId: uuid("audit_id"), externalId: text("external_id"), createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("messaging_deliveries_outcome_unique").on(table.userId, table.threadId, table.runId, table.outcome, table.inboundId),
  foreignKey({ name: "messaging_deliveries_inbound_user_fk", columns: [table.inboundId, table.userId], foreignColumns: [messagingInbound.id, messagingInbound.userId] }).onDelete("cascade"),
  foreignKey({ name: "messaging_deliveries_run_fk", columns: [table.threadId, table.runId], foreignColumns: [runs.threadId, runs.id] }).onDelete("cascade"),
  index("messaging_deliveries_pending_idx").on(table.status, table.availableAt),
  check("messaging_deliveries_status_check", sql`${table.status} in ('pending','sending','sent','failed','uncertain','cancelled')`),
]);

export const routineNotifications = pgTable("routine_notifications", {
  id: uuid("id").primaryKey().defaultRandom(), userId: uuid("user_id").notNull(), botId: uuid("bot_id").notNull(),
  threadId: uuid("thread_id").notNull(), runId: uuid("run_id").notNull(), outcome: text("outcome").$type<RunStatus>().notNull(),
  title: text("title").notNull(), preview: text("preview").notNull().default(""), read: boolean("read").notNull().default(false), externalSkipped: integer("external_skipped").notNull().default(0),
  digestAt: timestamp("digest_at", { withTimezone: true }),
  digestMember: boolean("digest_member").notNull().default(false),
  completion: text("completion").$type<import("@ownbot/contracts").NotificationCompletion>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("routine_notifications_run_outcome_unique").on(table.userId, table.threadId, table.runId, table.outcome),
  check("routine_notifications_completion_check", sql`${table.completion} is null or ${table.completion} in ('proposed_done', 'done')`),
  uniqueIndex("routine_notifications_digest_unique").on(table.userId, table.botId, table.digestAt)
    .where(sql`${table.digestAt} is not null and not ${table.digestMember}`),
  foreignKey({ name: "routine_notifications_thread_context_fk", columns: [table.threadId, table.userId, table.botId], foreignColumns: [threads.id, threads.userId, threads.botId] }).onDelete("cascade"),
  foreignKey({ name: "routine_notifications_run_fk", columns: [table.threadId, table.runId], foreignColumns: [runs.threadId, runs.id] }).onDelete("cascade"),
  index("routine_notifications_user_created_idx").on(table.userId, table.createdAt, table.id),
]);

const serviceRoles = ["api", "worker", "supervisor"] as const;
export type ServiceRole = (typeof serviceRoles)[number];
const serviceArtifactStores = ["local", "s3"] as const;
export type ServiceArtifactStore = (typeof serviceArtifactStores)[number];

export const serviceInstances = pgTable("service_instances", {
  id: uuid("id").primaryKey(),
  role: text("role").$type<ServiceRole>().notNull(),
  version: text("version").notNull(),
  artifactStore: text("artifact_store").$type<ServiceArtifactStore>().notNull().default("local"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  lastSeen: timestamp("last_seen", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  check("service_instances_role_check", oneOf(table.role, serviceRoles)),
  check("service_instances_artifact_store_check", oneOf(table.artifactStore, serviceArtifactStores)),
  index("service_instances_role_last_seen_idx").on(table.role, table.lastSeen),
]);

export const workerHeartbeats = pgTable("worker_heartbeats", {
  id: uuid("id").primaryKey(), ready: boolean("ready").notNull(), heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }).notNull().defaultNow(),
});

export const hostDrain = pgTable("host_drain", {
  id: integer("id").primaryKey(),
  reason: text("reason").$type<"backup" | "update">().notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  owner: uuid("owner").notNull(),
}, (table) => [
  check("host_drain_singleton_check", sql`${table.id} = 1`),
  check("host_drain_reason_check", sql`${table.reason} in ('backup', 'update')`),
]);

const teachSessionStatuses = ["recording", "drafting", "draft", "saved", "discarded", "expired"] as const;
export const teachSessions = pgTable("teach_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  goal: text("goal").notNull(),
  status: text("status").$type<(typeof teachSessionStatuses)[number]>().notNull().default("recording"),
  recording: jsonb("recording").$type<TeachRecording>(),
  draft: jsonb("draft").$type<DraftSkill>(),
  truncated: boolean("truncated").notNull().default(false),
  leaseId: uuid("lease_id"),
  generation: integer("generation"),
  instance: text("instance"),
  skillId: uuid("skill_id"),
  skillName: text("skill_name"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ name: "teach_session_bot_scope_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  check("teach_session_status_check", oneOf(table.status, teachSessionStatuses)),
  check("teach_session_recording_check", sql`${table.recording} is null or (
    ${table.status} in ('recording', 'drafting') and jsonb_typeof(${table.recording}) = 'object' and
    octet_length(${table.recording}::text) <= ${sql.raw(String(TEACH_MAX_RECORDING_BYTES))}
  )`),
  check("teach_session_draft_check", sql`(${table.status} = 'draft') = (${table.draft} is not null)`),
  check("teach_session_lease_check", sql`(${table.leaseId} is null) = (${table.generation} is null) and
    (${table.leaseId} is null) = (${table.instance} is null) and
    (${table.leaseId} is null or ${table.status} in ('recording', 'drafting'))`),
  check("teach_session_saved_check", sql`(${table.status} = 'saved') = (${table.skillId} is not null)
    and (${table.skillId} is null) = (${table.skillName} is null)`),
  index("teach_sessions_user_bot_idx").on(table.userId, table.botId),
  index("teach_sessions_expiry_idx").on(table.expiresAt),
]);

/**
 * Failed webhook verifications per client address (hashed) and minute, across all routines: junk
 * from one client neither reaches a routine's budget nor blocks other senders. Not user data: the
 * sender has no session, so the rows carry no owner.
 */
export const routineHookFailures = pgTable("routine_hook_failures", {
  clientKey: text("client_key").notNull(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  count: integer("count").notNull().default(0),
}, (table) => [
  primaryKey({ columns: [table.clientKey, table.windowStart] }),
  index("routine_hook_failures_window_idx").on(table.windowStart),
]);

/** Usage is recorded per LLM call or per run when a remote runtime reports only a total. */
export type UsageSource = "llm_call" | "run";

/**
 * The usage ledger: one row per LLM call ("llm_call"), or per run for remote runtimes that only
 * report RUN_FINISHED.usage ("run"). Only user_id is a foreign key: bot_id, thread_id and
 * run_id are plain ids so that archiving or deleting a bot or thread keeps its cost history;
 * deleting the user removes their ledger. Never holds message content.
 */
export const usageRecords = pgTable(
  "usage_records",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    botId: uuid("bot_id").notNull(),
    threadId: uuid("thread_id").notNull(),
    runId: uuid("run_id").notNull(),
    source: text("source").$type<UsageSource>().notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    // null when the provider reported no usage before the call ended (usage_missing).
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    // null when the price is not configured or the tokens are unknown.
    costUsd: numeric("cost_usd", { mode: "number" }),
    usageMissing: boolean("usage_missing").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Per-user totals over a time range (group by day, or by bot within the range).
    index("usage_records_user_id_created_at_idx").on(table.userId, table.createdAt),
    // One bot's usage over a time range.
    index("usage_records_user_id_bot_id_created_at_idx").on(
      table.userId,
      table.botId,
      table.createdAt,
    ),
    check("usage_records_source_check", sql`${table.source} in ('llm_call', 'run')`),
    check(
      "usage_records_non_negative_check",
      sql`${table.inputTokens} >= 0 and ${table.outputTokens} >= 0 and ${table.costUsd} >= 0`,
    ),
    // A missing usage report has no token counts to show.
    check(
      "usage_records_missing_has_no_tokens_check",
      sql`not ${table.usageMissing} or (${table.inputTokens} is null and ${table.outputTokens} is null)`,
    ),
  ],
);

/** `column in ('a', 'b', ...)` for a CHECK constraint over a fixed list of values. */
function oneOf(column: AnyPgColumn, values: readonly string[]): SQL {
  return sql`${column} in (${sql.raw(values.map((value) => `'${value}'`).join(", "))})`;
}

/**
 * A user's policy rules. bot_id null → the rule applies to every bot of the user.
 * `match` is a PolicyRuleMatch, validated when written (insertPolicyRule) and again when evaluated.
 * Configuration, not history: deleting the user or the bot deletes the rules.
 */
export const policyRules = pgTable(
  "policy_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // FK (bot_id, user_id) → bots(id, user_id) below: a rule can only name one of its user's bots.
    botId: uuid("bot_id"),
    effect: text("effect").$type<PolicyEffect>().notNull(),
    match: jsonb("match").notNull(),
    label: text("label").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("policy_rules_user_id_bot_id_idx").on(table.userId, table.botId),
    foreignKey({
      name: "policy_rules_bot_id_user_id_fk",
      columns: [table.botId, table.userId],
      foreignColumns: [bots.id, bots.userId],
    }).onDelete("cascade"),
    check("policy_rules_effect_check", oneOf(table.effect, POLICY_EFFECTS)),
  ],
);

/**
 * Team approval rules (Approvals): set by an administrator for everyone, shown locked to members.
 * Same match and effects as policy_rules; bot_id null → every bot. Configuration of the deployment,
 * not of a user: removing the administrator who wrote one keeps it (created_by set null).
 */
export const teamPolicyRules = pgTable(
  "team_policy_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    botId: uuid("bot_id").references(() => bots.id, { onDelete: "cascade" }),
    effect: text("effect").$type<PolicyEffect>().notNull(),
    match: jsonb("match").notNull(),
    label: text("label").notNull().default(""),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("team_policy_rules_bot_id_idx").on(table.botId),
    check("team_policy_rules_effect_check", oneOf(table.effect, POLICY_EFFECTS)),
  ],
);

/**
 * Boundaries (OpenBot): the deployment's "Bots may never" rules, CEL expressions checked before
 * anything else for every action. Written by an administrator only, after the expression was checked.
 */
export const policyBoundaries = pgTable(
  "policy_boundaries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    label: text("label").notNull(),
    expression: text("expression").notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("policy_boundaries_label_check", sql`char_length(${table.label}) between 1 and ${sql.raw(String(BOUNDARY_LABEL_MAX_LENGTH))}`),
    check("policy_boundaries_expression_check", sql`char_length(${table.expression}) between 1 and ${sql.raw(String(BOUNDARY_EXPRESSION_MAX_LENGTH))}`),
  ],
);

/** The host's speech server: one row (id = true), absent while voice is off. */
export const voiceSettings = pgTable("voice_settings", {
  id: boolean("id").primaryKey().default(true),
  endpoint: text("endpoint").notNull(),
  transcriptionModel: text("transcription_model").notNull(),
  speechModel: text("speech_model").notNull(),
  voice: text("voice").notNull(),
  language: text("language"),
  ciphertext: text("ciphertext"),
}, (table) => [check("voice_settings_singleton", sql`${table.id}`)]);

/**
 * The deployment's governance settings: one row (id = true), absent until an administrator changes
 * something; the defaults (contracts DEFAULT_TEAM_APPROVAL_SETTINGS, enforce) apply without it.
 */
export const policySettings = pgTable(
  "policy_settings",
  {
    id: boolean("id").primaryKey().default(true),
    boundaryMode: text("boundary_mode").$type<BoundaryMode>().notNull().default("enforce"),
    memberRules: boolean("member_rules").notNull().default(true),
    requireAutoReview: boolean("require_auto_review").notNull().default(false),
    sandboxCommandsCap: text("sandbox_commands_cap").$type<SandboxCommandPolicy>().notNull().default("allow"),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("policy_settings_singleton_check", sql`${table.id}`),
    check("policy_settings_boundary_mode_check", oneOf(table.boundaryMode, BOUNDARY_MODES)),
    check("policy_settings_sandbox_commands_cap_check", oneOf(table.sandboxCommandsCap, SANDBOX_COMMAND_POLICIES)),
  ],
);

/**
 * A person's own "Before a bot acts" settings; absent until changed (contracts
 * DEFAULT_APPROVAL_PREFERENCES apply without a row).
 */
export const approvalPreferences = pgTable(
  "approval_preferences",
  {
    userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
    askBeforeChanges: boolean("ask_before_changes").notNull().default(false),
    autoReview: boolean("auto_review").notNull().default(false),
    sandboxCommands: text("sandbox_commands").$type<SandboxCommandPolicy>().notNull().default("ask"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check("approval_preferences_sandbox_commands_check", oneOf(table.sandboxCommands, SANDBOX_COMMAND_POLICIES))],
);

/**
 * The audit trail of governed actions: one "action.decided" row, committed
 * before the action may run, and an "action.failed" row when an allowed action threw; a person's
 * answer to an "ask" is an "action.approved" / "action.rejected" row pointing at it. Append-only:
 * triggers refuse UPDATE, ad-hoc DELETE and TRUNCATE. The worker can purge expired rows. No foreign
 * keys to users/bots/threads: the trail outlives them, and a cascading delete would be refused.
 * Never holds message text, arguments, results or error messages — only names, ids and the target
 * (a closed schema, contracts AuditTargetSchema, checked by insertAuditEvent).
 */
export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Whose action it was; every read filters on it.
    userId: uuid("user_id").notNull(),
    // Null only for BOTLESS_AUDIT_EVENT_TYPES: those belong to the user, not to a bot.
    botId: uuid("bot_id"),
    threadId: uuid("thread_id"),
    // runs has the primary key (thread_id, id): a run id is only read together with thread_id.
    runId: uuid("run_id"),
    // The model's id for the tool call: unique only within its run, so read with (thread_id, run_id).
    toolCallId: text("tool_call_id"),
    initiatorKind: text("initiator_kind").$type<AuditInitiatorKind>().notNull(),
    eventType: text("event_type").$type<AuditEventType>().notNull(),
    // The canonical tool name and its intent, from the server's registry.
    action: text("action").notNull(),
    intent: text("intent").$type<ActionIntent>().notNull(),
    // What the action acts on (contracts AuditTargetSchema); {} when nothing is named.
    target: jsonb("target").$type<AuditTarget>().notNull().default({}),
    decision: text("decision").$type<AuditDecision>().notNull(),
    decisionSource: text("decision_source").$type<AuditDecisionSource>().notNull(),
    // The deciding rule (Boundaries, team or personal); it may be deleted later, so no FK, and its label is copied.
    ruleId: uuid("rule_id"),
    ruleLabel: text("rule_label"),
    // Why, in words (PolicyDecision.reason, cut to AUDIT_REASON_MAX_LENGTH); null on rows from before GOV1.
    reason: text("reason"),
    // A Boundaries rule that matched in Trial mode: the action went on, and the rule is noted here.
    trialRuleId: uuid("trial_rule_id"),
    trialRuleLabel: text("trial_rule_label"),
    // Whether the action was handed over to run.
    carriedOut: boolean("carried_out").notNull(),
    // action.failed: the decided row of the same action, and the error's class name (no message).
    decidedEventId: uuid("decided_event_id"),
    errorName: text("error_name"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // One user's trail, newest first (keyset on created_at, id).
    index("audit_events_user_id_created_at_idx").on(table.userId, table.createdAt.desc(), table.id.desc()),
    // Retention scans by age across users and preserves decisions that surviving rows need.
    index("audit_events_created_at_id_idx").on(table.createdAt, table.id),
    index("audit_events_decided_event_id_idx").on(table.decidedEventId).where(sql`${table.decidedEventId} is not null`),
    // Join with the run's event log.
    index("audit_events_thread_id_run_id_idx")
      .on(table.threadId, table.runId)
      .where(sql`${table.runId} is not null`),
    foreignKey({
      name: "audit_events_decided_event_id_fk",
      columns: [table.decidedEventId],
      foreignColumns: [table.id],
    }),
    check("audit_events_initiator_kind_check", oneOf(table.initiatorKind, AUDIT_INITIATOR_KINDS)),
    check("audit_events_event_type_check", oneOf(table.eventType, AUDIT_EVENT_TYPES)),
    check("audit_events_decision_check", oneOf(table.decision, AUDIT_DECISIONS)),
    check("audit_events_decision_source_check", oneOf(table.decisionSource, AUDIT_DECISION_SOURCES)),
    // Only an allowed action is ever handed over.
    check("audit_events_carried_out_allowed_check", sql`not ${table.carriedOut} or ${table.decision} = 'allow'`),
    // A failure or answer row points at its decision; a decision row and a person's own request stand alone.
    check(
      "audit_events_decided_event_check",
      sql`(${oneOf(table.eventType, [
        "action.decided", "action.observed", "secret.changed", "mcp.credential_changed", "mcp.connection_tested",
        "composio.connection_changed", "audit.exported", "provider.owner_credential_used", "routine.webhook_received", "routine.created", "routine.updated", "routine.paused", "bot.restriction_lifted", "sandbox.egress_changed",
        "sandbox.computer_started", "sandbox.computer_stopped", "sandbox.screen_mode_changed",
        "sandbox.terminal_opened", "sandbox.terminal_closed", "sandbox.file_downloaded",
        ...AUTH_AUDIT_EVENT_TYPES, ...USER_COMPUTER_LIFECYCLE_EVENTS, "user_computer.requested",
        "user_computer.grant_enabled", "user_computer.grant_disabled", "user_computer.command_preference_changed", "question.answered",
      ])}) = (${table.decidedEventId} is null)`,
    ),
    check("audit_events_bot_check", sql`${table.botId} is not null or ${oneOf(table.eventType, BOTLESS_AUDIT_EVENT_TYPES)}`),
    check("audit_events_trial_rule_check", sql`(${table.trialRuleId} is null) = (${table.trialRuleLabel} is null)`),
    check("audit_events_run_has_thread_check", sql`${table.runId} is null or ${table.threadId} is not null`),
    // A tool call id is only unique within its run.
    check("audit_events_tool_call_has_run_check", sql`${table.toolCallId} is null or ${table.runId} is not null`),
    check("audit_events_target_object_check", sql`jsonb_typeof(${table.target}) = 'object'`),
    // An approval allows, a rejection denies.
    check(
      "audit_events_answer_decision_check",
      sql`(${table.eventType} <> 'action.approved' or ${table.decision} = 'allow') and (${table.eventType} <> 'action.rejected' or ${table.decision} = 'deny')`,
    ),
  ],
);

/**
 * The ledger of tool calls with side effects: every call of a "write"
 * tool and every call that waits for approval. The idempotency key is (thread_id, run_id,
 * tool_call_id) — the model's tool call id is only unique within its run — together with the
 * fingerprint of the arguments the server stored: a replay with other arguments is refused. Holds
 * no arguments or results (those are in messages), only their fingerprint. Status changes are
 * compare-and-set (repos/effects.ts) along contracts EFFECT_TRANSITIONS.
 */
export const externalEffects = pgTable(
  "external_effects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull(),
    botId: uuid("bot_id").notNull(),
    // The run that proposed the call.
    threadId: uuid("thread_id").notNull(),
    runId: uuid("run_id").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    tool: text("tool").notNull(),
    intent: text("intent").$type<ActionIntent>().notNull(),
    // sha256 (hex) of the canonical JSON of the arguments.
    argsFingerprint: text("args_fingerprint").notNull(),
    status: text("status").$type<EffectStatus>().notNull(),
    // The action.decided row (ask or allow); no FK, like every reference into the audit trail.
    decidedAuditId: uuid("decided_audit_id").notNull(),
    // The run that executed it after approval: another run of the same thread.
    executedRunId: uuid("executed_run_id"),
    taskContinueAt: timestamp("task_continue_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("external_effects_tool_call_unique").on(table.threadId, table.runId, table.toolCallId),
    unique("external_effects_id_scope_unique").on(table.id, table.userId, table.threadId, table.botId),
    foreignKey({
      name: "external_effects_run_fk",
      columns: [table.threadId, table.runId],
      foreignColumns: [runs.threadId, runs.id],
    }).onDelete("cascade"),
    // Cascades like run_id: a thread delete removes both runs in one statement and fires their RI
    // triggers in row order, so a NO ACTION check on the executing run could run before the
    // proposing run's cascade removed the effect (23503). SET NULL would also null thread_id.
    foreignKey({
      name: "external_effects_executed_run_fk",
      columns: [table.threadId, table.executedRunId],
      foreignColumns: [runs.threadId, runs.id],
    }).onDelete("cascade"),
    check("external_effects_status_check", oneOf(table.status, EFFECT_STATUSES)),
    check("external_effects_task_continue_check", sql`${table.taskContinueAt} is null or ${table.tool} = 'task_continue'`),
    check("external_effects_args_fingerprint_check", sql`${table.argsFingerprint} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const botInboxes = pgTable("bot_inboxes", {
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  threadId: uuid("thread_id").notNull().unique(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.botId] }),
  foreignKey({
    name: "bot_inbox_thread_scope_fk",
    columns: [table.threadId, table.userId, table.botId],
    foreignColumns: [threads.id, threads.userId, threads.botId],
  }).onDelete("cascade"),
]);

export const botDeliveries = pgTable("bot_deliveries", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  senderBotId: uuid("sender_bot_id").notNull(),
  senderName: text("sender_name").notNull(),
  sourceThreadId: uuid("source_thread_id").notNull(),
  sourceRunId: uuid("source_run_id").notNull(),
  recipientBotId: uuid("recipient_bot_id").notNull(),
  recipientThreadId: uuid("recipient_thread_id").notNull(),
  redirectedFromThreadId: uuid("redirected_from_thread_id"),
  originEffectId: uuid("origin_effect_id"),
  argsFingerprint: text("args_fingerprint"),
  replyToMessageId: uuid("reply_to_message_id"),
  text: text("text").notNull(),
  attachments: jsonb("attachments").$type<Attachment[]>(),
  expectsReply: boolean("expects_reply").notNull(),
  status: text("status").$type<"queued" | "admitted" | "discarded">().notNull().default("queued"),
  discardReason: text("discard_reason").$type<BotDeliveryDiscardReason>(),
  /** Set when the sender stopped this request with interrupt_agent: it then gets no automatic reply. */
  interruptedAt: timestamp("interrupted_at", { withTimezone: true }),
  recipientRunId: uuid("recipient_run_id"),
  recipientMessageId: text("recipient_message_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  // One send reaches each recipient once; a joined reply turn admits several deliveries.
  unique("bot_delivery_effect_unique").on(table.userId, table.originEffectId, table.recipientBotId),
  unique("bot_delivery_owner_unique").on(table.userId, table.id),
  unique("bot_delivery_reply_unique").on(table.userId, table.replyToMessageId),
  foreignKey({
    name: "bot_delivery_reply_scope_fk",
    columns: [table.userId, table.replyToMessageId],
    foreignColumns: [table.userId, table.id],
  }).onDelete("cascade"),
  unique("bot_delivery_recipient_message_unique").on(table.recipientThreadId, table.recipientMessageId),
  foreignKey({
    name: "bot_delivery_recipient_run_fk",
    columns: [table.recipientThreadId, table.recipientRunId],
    foreignColumns: [runs.threadId, runs.id],
  }).onDelete("cascade"),
  foreignKey({
    name: "bot_delivery_recipient_message_fk",
    columns: [table.recipientThreadId, table.recipientMessageId],
    foreignColumns: [messages.threadId, messages.id],
  }).onDelete("cascade"),
  foreignKey({
    name: "bot_delivery_source_thread_scope_fk",
    columns: [table.sourceThreadId, table.userId, table.senderBotId],
    foreignColumns: [threads.id, threads.userId, threads.botId],
  }).onDelete("cascade"),
  foreignKey({
    name: "bot_delivery_recipient_thread_scope_fk",
    columns: [table.recipientThreadId, table.userId, table.recipientBotId],
    foreignColumns: [threads.id, threads.userId, threads.botId],
  }).onDelete("cascade"),
  foreignKey({
    name: "bot_delivery_redirected_thread_scope_fk",
    columns: [table.redirectedFromThreadId, table.userId, table.recipientBotId],
    foreignColumns: [threads.id, threads.userId, threads.botId],
  }).onDelete("cascade"),
  foreignKey({
    name: "bot_delivery_run_scope_fk",
    columns: [table.sourceThreadId, table.sourceRunId],
    foreignColumns: [runs.threadId, runs.id],
  }).onDelete("cascade"),
  foreignKey({
    name: "bot_delivery_effect_scope_fk",
    columns: [table.originEffectId, table.userId, table.sourceThreadId, table.senderBotId],
    foreignColumns: [externalEffects.id, externalEffects.userId, externalEffects.threadId, externalEffects.botId],
  }).onDelete("cascade"),
  check("bot_delivery_distinct_bots", sql`${table.senderBotId} <> ${table.recipientBotId}`),
  check("bot_delivery_reply_fyi", sql`${table.replyToMessageId} is null or not ${table.expectsReply}`),
  check("bot_delivery_origin", sql`
    (${table.originEffectId} is not null and ${table.argsFingerprint} is not null) or
    (${table.originEffectId} is null and ${table.argsFingerprint} is null and ${table.replyToMessageId} is not null)
  `),
  check("bot_delivery_dispatch_state", sql`
    (${table.status} = 'queued' and ${table.recipientRunId} is null and ${table.recipientMessageId} is null and ${table.discardReason} is null) or
    (${table.status} = 'admitted' and ${table.recipientRunId} is not null and ${table.recipientMessageId} is not null and ${table.discardReason} is null) or
    (${table.status} = 'discarded' and ${table.recipientRunId} is null and ${table.recipientMessageId} is null and ${table.discardReason} in ('recipient_unavailable', 'cancelled'))`),
  check("bot_delivery_fingerprint", sql`${table.argsFingerprint} ~ '^[0-9a-f]{64}$'`),
  check("bot_delivery_text_length", sql`char_length(${table.text}) between 1 and ${sql.raw(String(BOT_MESSAGE_MAX_CHARACTERS))}`),
  index("bot_delivery_inbox_order").on(table.userId, table.recipientThreadId, table.createdAt, table.id),
  index("bot_delivery_source_thread_idx").on(table.sourceThreadId),
  index("bot_delivery_recipient_thread_idx").on(table.recipientThreadId),
  index("bot_delivery_origin_effect_idx").on(table.originEffectId),
]);

/**
 * A group conversation of one owner and its member bots. Not a thread: a thread has exactly one
 * bot and its message tree feeds that bot's runs, while a channel's history is a flat log every
 * member reads. `next_message_seq` hands out the history order under the channel's row lock.
 */
export const channels = pgTable("channels", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  isolated: boolean("isolated").notNull().default(false),
  resetSeq: bigint("reset_seq", { mode: "number" }).notNull().default(0),
  summaryThrough: bigint("summary_through", { mode: "number" }).notNull().default(0),
  summaryVersion: integer("summary_version").notNull().default(0),
  summaryText: text("summary_text").notNull().default(""),
  nextMessageSeq: bigint("next_message_seq", { mode: "number" }).notNull().default(0),
  readSeq: bigint("read_seq", { mode: "number" }).notNull().default(0),
  // What the channel is for and how its members work together; every member reads it.
  instructions: text("instructions").notNull().default(""),
  // The member that routes a message that names nobody (checked to be a member by the service).
  leadBotId: uuid("lead_bot_id"),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("channels_id_user_id_unique").on(table.id, table.userId),
  index("channels_user_id_updated_at_idx").on(table.userId, table.updatedAt.desc(), table.id.desc()),
  check("channels_name_length", sql`char_length(${table.name}) between 1 and ${sql.raw(String(CHANNEL_NAME_MAX_LENGTH))}`),
  check("channels_next_message_seq_check", sql`${table.nextMessageSeq} >= 0`),
  check("channels_read_seq_check", sql`${table.readSeq} between 0 and ${table.nextMessageSeq}`),
  check("channels_instructions_length", sql`char_length(${table.instructions}) <= ${sql.raw(String(CHANNEL_INSTRUCTIONS_MAX_LENGTH))}`),
  foreignKey({ name: "channels_lead_bot_scope_fk", columns: [table.leadBotId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
]);

const nilArtifactDimension = sql`'00000000-0000-0000-0000-000000000000'::uuid`;

export const artifacts = pgTable("artifacts", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  familyId: uuid("family_id").notNull(),
  version: integer("version").notNull(),
  botId: uuid("bot_id").references(() => bots.id, { onDelete: "set null" }),
  channelId: uuid("channel_id"),
  name: text("name").notNull(),
  mediaType: text("media_type").$type<Attachment["mediaType"]>().notNull(),
  sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
  sha256: text("sha256").notNull(),
  storageKey: text("storage_key").notNull(),
  sourceThreadId: uuid("source_thread_id"),
  sourceRunId: uuid("source_run_id"),
  sourceToolCallId: text("source_tool_call_id"),
  operationKey: text("operation_key").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  pendingChatUpload: boolean("pending_chat_upload").notNull().default(false),
}, (table) => [
  unique("artifacts_user_id_id_unique").on(table.userId, table.id),
  foreignKey({ name: "artifacts_family_fk", columns: [table.userId, table.familyId], foreignColumns: [table.userId, table.id] }).onDelete("cascade"),
  foreignKey({ name: "artifacts_channel_fk", columns: [table.channelId, table.userId], foreignColumns: [channels.id, channels.userId] }),
  foreignKey({ name: "artifacts_source_run_fk", columns: [table.sourceThreadId, table.sourceRunId], foreignColumns: [runs.threadId, runs.id] }).onDelete("set null"),
  unique("artifacts_family_version_unique").on(table.familyId, table.version),
  uniqueIndex("artifacts_family_name_unique").on(table.userId, sql`coalesce(${table.botId}, ${nilArtifactDimension})`, sql`coalesce(${table.channelId}, ${nilArtifactDimension})`, sql`lower(${table.name})`).where(sql`${table.version} = 1 and ${table.operationKey} not like '${sql.raw(CHAT_UPLOAD_OPERATION_PREFIX)}%'`),
  unique("artifacts_user_operation_unique").on(table.userId, table.operationKey),
  index("artifacts_list_idx").on(table.userId, table.createdAt.desc(), table.id.desc()),
  index("artifacts_bot_list_idx").on(table.userId, table.botId, table.createdAt.desc(), table.id.desc()),
  index("artifacts_family_idx").on(table.familyId, table.version.desc()),
  index("artifacts_channel_idx").on(table.userId, table.channelId),
  index("artifacts_source_thread_idx").on(table.userId, table.sourceThreadId),
  index("artifacts_pending_chat_upload_idx").on(table.createdAt, table.id).where(sql`${table.pendingChatUpload}`),
  check("artifacts_version_check", sql`${table.version} >= 1`),
  check("artifacts_root_check", sql`(${table.version} = 1) = (${table.familyId} = ${table.id})`),
  check("artifacts_size_check", sql`${table.sizeBytes} >= 0`),
  check("artifacts_sha256_check", sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
  check("artifacts_name_check", sql`char_length(${table.name}) between 1 and 255`),
  check("artifacts_media_type_check", oneOf(table.mediaType, ARTIFACT_MEDIA_TYPES)),
  check("artifacts_source_check", sql`(${table.sourceRunId} is null) = (${table.sourceThreadId} is null)`),
]);

/** A bot of the channel's owner that reads and writes its history. Removing a member deletes the row. */
export const channelMembers = pgTable("channel_members", {
  channelId: uuid("channel_id").notNull(),
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  primaryKey({ name: "channel_members_pk", columns: [table.channelId, table.botId] }),
  foreignKey({ name: "channel_members_channel_scope_fk", columns: [table.channelId, table.userId], foreignColumns: [channels.id, channels.userId] }).onDelete("cascade"),
  // Bots are archived, not deleted: a bot row goes only with its user, and these rows go with it.
  foreignKey({ name: "channel_members_bot_scope_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  index("channel_members_user_bot_idx").on(table.userId, table.botId),
]);

/**
 * Durable facts every member of a channel keeps: saved by a member with
 * channel_remember or by the person, and given to each member's turn as data. One row per text.
 */
export const channelMemories = pgTable("channel_memories", {
  id: uuid("id").primaryKey().defaultRandom(),
  channelId: uuid("channel_id").notNull(),
  userId: uuid("user_id").notNull(),
  text: text("text").notNull(),
  // The member that saved it; null when the person did.
  createdByBotId: uuid("created_by_bot_id"),
  // The tool call that saved it, so a retried call saves nothing more.
  operationId: text("operation_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  unique("channel_memories_text_unique").on(table.channelId, table.text),
  unique("channel_memories_operation_unique").on(table.userId, table.operationId),
  foreignKey({ name: "channel_memories_channel_scope_fk", columns: [table.channelId, table.userId], foreignColumns: [channels.id, channels.userId] }).onDelete("cascade"),
  foreignKey({ name: "channel_memories_bot_scope_fk", columns: [table.createdByBotId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  check("channel_memories_text_check", sql`char_length(${table.text}) between 1 and ${sql.raw(String(CHANNEL_MEMORY_MAX_CHARACTERS))}`),
]);

/** The full-text document of a bot memory; queries use this exact expression to hit bot_memories_search_idx. */
export function botMemorySearchVector(text: AnyPgColumn): SQL {
  return sql`to_tsvector('simple'::regconfig, normalize(${text}, NFC))`;
}

/**
 * A bot's own memory: short facts it keeps across its chats.
 * Essential ones go with every turn; searchable ones it finds with search_memories. user_controlled:
 * the person wrote it or chose its inclusion, so the bot cannot change or forget it.
 */
export const botMemories = pgTable("bot_memories", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  text: text("text").notNull(),
  origin: text("origin").$type<BotMemoryOrigin>().notNull(),
  inclusion: text("inclusion").$type<BotMemoryInclusion>().notNull(),
  userControlled: boolean("user_controlled").notNull().default(false),
  // Normalized host (normalizeMemorySite): the memory is about this website.
  site: text("site"),
  // Where the bot saved it; null when the person did.
  sourceThreadId: uuid("source_thread_id"),
  sourceRunId: uuid("source_run_id"),
  sourceToolCallId: text("source_tool_call_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  foreignKey({ name: "bot_memories_bot_scope_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  unique("bot_memories_scope_id_unique").on(table.userId, table.botId, table.id),
  uniqueIndex("bot_memories_text_unique").on(table.botId, sql`lower(${table.text})`),
  index("bot_memories_bot_idx").on(table.userId, table.botId, table.site),
  index("bot_memories_search_idx").using("gin", botMemorySearchVector(table.text)),
  check("bot_memories_text_check", sql`char_length(${table.text}) between 1 and ${sql.raw(String(BOT_MEMORY_MAX_CHARACTERS))}`),
  check("bot_memories_origin_check", oneOf(table.origin, BOT_MEMORY_ORIGINS)),
  check("bot_memories_inclusion_check", oneOf(table.inclusion, BOT_MEMORY_INCLUSIONS)),
  check("bot_memories_site_check", sql`${table.site} is null or char_length(${table.site}) between 1 and ${sql.raw(String(BOT_MEMORY_SITE_MAX_LENGTH))}`),
]);

export const skills = pgTable("skills", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull(),
  // Set in the same transaction that inserts revision 1.
  latestRevisionId: uuid("latest_revision_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  unique("skills_user_slug_unique").on(table.userId, table.slug),
  unique("skills_scope_id_unique").on(table.userId, table.id),
  foreignKey({
    name: "skills_latest_revision_fk",
    columns: [table.userId, table.id, table.latestRevisionId],
    foreignColumns: latestSkillRevisionColumns(),
  }),
  check("skills_name_check", sql`${table.name} = ${table.slug} and ${table.slug} ~ '^[a-z0-9-]{1,64}$'`),
  check("skills_description_check", sql`char_length(${table.description}) between 1 and 1024`),
]);

function latestSkillRevisionColumns(): [AnyPgColumn<{ tableName: "skill_revisions" }>, AnyPgColumn<{ tableName: "skill_revisions" }>, AnyPgColumn<{ tableName: "skill_revisions" }>] {
  return [skillRevisions.userId, skillRevisions.skillId, skillRevisions.id];
}

export const skillRevisions = pgTable("skill_revisions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  skillId: uuid("skill_id").notNull(),
  number: integer("number").notNull(),
  content: text("content").notNull(),
  files: jsonb("files").$type<SkillFiles>().notNull().default({}),
  github: jsonb("github").$type<SkillGithubSource>(),
  contentDigest: text("content_digest").notNull(),
  source: text("source").$type<SkillSource>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  foreignKey({ name: "skill_revisions_skill_fk", columns: [table.userId, table.skillId], foreignColumns: [skills.userId, skills.id] }).onDelete("cascade"),
  unique("skill_revisions_scope_id_unique").on(table.userId, table.skillId, table.id),
  unique("skill_revisions_number_unique").on(table.userId, table.skillId, table.number),
  check("skill_revisions_number_check", sql`${table.number} >= 1`),
  check("skill_revisions_content_check", sql`octet_length(${table.content}) between 1 and ${sql.raw(String(SKILL_MAX_BYTES))}`),
  check("skill_revisions_digest_check", sql`${table.contentDigest} ~ '^[0-9a-f]{64}$'`),
  check("skill_revisions_source_check", oneOf(table.source, ["paste", "upload", "github", "bot"])),
  check("skill_revisions_github_check", sql`(${table.source} = 'github') = (${table.github} is not null)`),
]);

export const botSkills = pgTable("bot_skills", {
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  skillId: uuid("skill_id").notNull(),
  revisionId: uuid("revision_id").notNull(),
  enabled: boolean("enabled").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  primaryKey({ name: "bot_skills_pk", columns: [table.userId, table.botId, table.skillId] }),
  foreignKey({ name: "bot_skills_bot_scope_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  foreignKey({
    name: "bot_skills_revision_scope_fk",
    columns: [table.userId, table.skillId, table.revisionId],
    foreignColumns: [skillRevisions.userId, skillRevisions.skillId, skillRevisions.id],
  }).onDelete("cascade"),
  index("bot_skills_revision_idx").on(table.userId, table.skillId, table.revisionId),
]);

export const botBuiltinSkills = pgTable("bot_builtin_skills", {
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  skillId: text("skill_id").notNull(),
  revisionId: text("revision_id").notNull(),
  enabled: boolean("enabled").notNull(),
}, (table) => [
  primaryKey({ name: "bot_builtin_skills_pk", columns: [table.userId, table.botId, table.skillId] }),
  foreignKey({ name: "bot_builtin_skills_bot_scope_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  check("bot_builtin_skills_id_check", sql`${table.skillId} ~ '^builtin:[a-z0-9-]{1,64}$'`),
  check("bot_builtin_skills_digest_check", sql`${table.revisionId} ~ '^[0-9a-f]{64}$'`),
]);

/** Derived vectors are zero-padded to the indexed width. Padding preserves cosine distance. */
export const botMemoryEmbeddings = pgTable("bot_memory_embeddings", {
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  memoryId: uuid("memory_id").notNull(),
  modelId: text("model_id").notNull(),
  dimension: integer("dimension").notNull(),
  contentHash: text("content_hash").notNull(),
  embedding: vector("embedding", { dimensions: MEMORY_EMBEDDING_MAX_DIMENSION }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.botId, table.memoryId] }),
  foreignKey({
    name: "bot_memory_embeddings_memory_fk",
    columns: [table.userId, table.botId, table.memoryId],
    foreignColumns: [botMemories.userId, botMemories.botId, botMemories.id],
  }).onDelete("cascade"),
  check("bot_memory_embeddings_dimension_check", sql`${table.dimension} between 1 and ${sql.raw(String(MEMORY_EMBEDDING_MAX_DIMENSION))}`),
  index("bot_memory_embeddings_cosine_idx").using("hnsw", table.embedding.op("vector_cosine_ops")),
]);

/**
 * Memory changes are staged while a turn runs and applied to bot_memories in the transaction that
 * completes the run. Other terminal outcomes discard them. A run waiting for an answer keeps its
 * staged changes across restarts.
 * memory_id names the memory changed, or the id a memory added this turn will get.
 */
export const botMemoryChanges = pgTable("bot_memory_changes", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  threadId: uuid("thread_id").notNull(),
  runId: uuid("run_id").notNull(),
  toolCallId: text("tool_call_id").notNull(),
  action: text("action").$type<"add" | "edit" | "forget">().notNull(),
  memoryId: uuid("memory_id").notNull(),
  text: text("text"),
  inclusion: text("inclusion").$type<BotMemoryInclusion>(),
  // Whether the change sets the site; site null with it set clears the site.
  setsSite: boolean("sets_site").notNull().default(false),
  site: text("site"),
  // The memory's updated_at the bot saw, for an edit or forget of a memory from an earlier turn.
  baseUpdatedAt: timestamp("base_updated_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  foreignKey({ name: "bot_memory_changes_run_fk", columns: [table.threadId, table.runId], foreignColumns: [runs.threadId, runs.id] }).onDelete("cascade"),
  foreignKey({ name: "bot_memory_changes_bot_scope_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  uniqueIndex("bot_memory_changes_call_unique").on(table.userId, table.runId, table.toolCallId),
  index("bot_memory_changes_run_idx").on(table.runId),
  check("bot_memory_changes_action_check", oneOf(table.action, ["add", "edit", "forget"])),
  check("bot_memory_changes_inclusion_check", sql`${table.inclusion} is null or ${oneOf(table.inclusion, BOT_MEMORY_INCLUSIONS)}`),
  check("bot_memory_changes_text_check", sql`${table.text} is null or char_length(${table.text}) between 1 and ${sql.raw(String(BOT_MEMORY_MAX_CHARACTERS))}`),
]);

/**
 * The channel's shared history. The author is the server's actor at write time; a bot author keeps
 * its id and a snapshot of its name, so the attribution stays after the bot leaves the channel.
 */
export const channelMessages = pgTable("channel_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  channelId: uuid("channel_id").notNull(),
  userId: uuid("user_id").notNull(),
  seq: bigint("seq", { mode: "number" }).notNull(),
  authorKind: text("author_kind").$type<ChannelAuthorKind>().notNull(),
  authorUserId: uuid("author_user_id"),
  authorBotId: uuid("author_bot_id"),
  authorName: text("author_name"),
  text: text("text").notNull(),
  attachments: jsonb("attachments").$type<Attachment[]>(),
  sourceMessageIds: jsonb("source_message_ids").$type<string[]>(),
  kind: text("kind").$type<ChannelMessageKind>().notNull().default("message"),
  // The message this one replies to or answers, in the same channel.
  replyToMessageId: uuid("reply_to_message_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  unique("channel_messages_channel_seq_unique").on(table.channelId, table.seq),
  unique("channel_messages_scope_unique").on(table.id, table.channelId, table.userId),
  foreignKey({ name: "channel_messages_channel_scope_fk", columns: [table.channelId, table.userId], foreignColumns: [channels.id, channels.userId] }).onDelete("cascade"),
  foreignKey({ name: "channel_messages_author_bot_scope_fk", columns: [table.authorBotId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  check("channel_messages_author_kind_check", oneOf(table.authorKind, CHANNEL_AUTHOR_KINDS)),
  check("channel_messages_author_check", sql`
    (${table.authorKind} = 'person' and ${table.authorUserId} is not null and ${table.authorUserId} = ${table.userId} and ${table.authorBotId} is null) or
    (${table.authorKind} = 'bot' and ${table.authorBotId} is not null and ${table.authorUserId} is null and ${table.authorName} is not null)`),
  check("channel_messages_seq_check", sql`${table.seq} >= 1`),
  check("channel_messages_kind_check", oneOf(table.kind, CHANNEL_MESSAGE_KINDS)),
  foreignKey({ name: "channel_messages_reply_scope_fk", columns: [table.replyToMessageId, table.channelId, table.userId], foreignColumns: [table.id, table.channelId, table.userId] }).onDelete("cascade"),
  check("channel_messages_text_length", sql`char_length(${table.text}) between 1 and ${sql.raw(String(CHANNEL_MESSAGE_MAX_CHARACTERS))}`),
]);

/**
 * The thread where one member bot runs the channel's tasks: its own transcript, apart from the bot's
 * inbox and other channels. Created on the first dispatch; the thread cannot be archived or deleted
 * while this row exists, so every task of the pair stays in one thread.
 */
export const channelBotThreads = pgTable("channel_bot_threads", {
  channelId: uuid("channel_id").notNull(),
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  threadId: uuid("thread_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  // A context reset retires the pair's thread: the next task starts a new one (a new provider
  // session, no transcript). A retired thread stays hidden from the bot's chats and finishes its run.
  retiredAt: timestamp("retired_at", { withTimezone: true }),
}, (table) => [
  primaryKey({ name: "channel_bot_threads_pk", columns: [table.threadId] }),
  uniqueIndex("channel_bot_threads_current_unique").on(table.channelId, table.botId).where(sql`${table.retiredAt} is null`),
  unique("channel_bot_threads_thread_unique").on(table.threadId),
  foreignKey({ name: "channel_bot_threads_channel_scope_fk", columns: [table.channelId, table.userId], foreignColumns: [channels.id, channels.userId] }).onDelete("cascade"),
  foreignKey({ name: "channel_bot_threads_bot_scope_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  foreignKey({ name: "channel_bot_threads_thread_scope_fk", columns: [table.threadId, table.userId, table.botId], foreignColumns: [threads.id, threads.userId, threads.botId] }).onDelete("cascade"),
]);

/**
 * A person's request to one member bot: the request message, its dispatch
 * through the outbox, the run that answers it and the bot's result message. The run link follows an
 * approval continuation; the result is written once per task.
 */
/**
 * One send of the channel composer: its operation id, a fingerprint of what was sent, the message it
 * wrote and how it was routed. A retry with the same operation id and fingerprint returns the same
 * message and tasks; another fingerprint is a conflict. A lead routes it later (`lead_pending`).
 */
export const channelSends = pgTable("channel_sends", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull(),
  channelId: uuid("channel_id").notNull(),
  operationId: text("operation_id").notNull(),
  fingerprint: text("fingerprint").notNull(),
  messageId: uuid("message_id").notNull(),
  routing: text("routing").$type<ChannelRoutingState>().notNull(),
  rootInitiator: text("root_initiator").$type<InitiatorKind>().notNull().default("person"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  unique("channel_sends_operation_unique").on(table.userId, table.channelId, table.operationId),
  unique("channel_sends_message_unique").on(table.messageId),
  foreignKey({ name: "channel_sends_channel_scope_fk", columns: [table.channelId, table.userId], foreignColumns: [channels.id, channels.userId] }).onDelete("cascade"),
  foreignKey({ name: "channel_sends_message_scope_fk", columns: [table.messageId, table.channelId, table.userId], foreignColumns: [channelMessages.id, channelMessages.channelId, channelMessages.userId] }).onDelete("cascade"),
  check("channel_sends_routing_check", oneOf(table.routing, CHANNEL_ROUTING_STATES)),
  check("channel_sends_root_initiator_check", oneOf(table.rootInitiator, INITIATOR_KINDS)),
]);

/** Where a transferred task goes when the run that transferred it ends (channel_transfer). */
export interface ChannelTaskTransfer { botId: string; messageId: string; dependsOn: string[]; resources: string[]; operationId: string }

export const channelTasks = pgTable("channel_tasks", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  channelId: uuid("channel_id").notNull(),
  recipientBotId: uuid("recipient_bot_id").notNull(),
  operationId: text("operation_id").notNull(),
  requestMessageId: uuid("request_message_id").notNull(),
  requestSeq: bigint("request_seq", { mode: "number" }).notNull(),
  rootInitiator: text("root_initiator").$type<InitiatorKind>().notNull().default("person"),
  status: text("status").$type<ChannelTaskStatus>().notNull().default("queued"),
  discardReason: text("discard_reason").$type<ChannelTaskDiscardReason>(),
  executionThreadId: uuid("execution_thread_id"),
  runId: uuid("run_id"),
  resultMessageId: uuid("result_message_id"),
  kind: text("kind").$type<ChannelTaskKind>().notNull().default("request"),
  // The task a subtask serves, or the task a continuation resumes (same channel and owner).
  parentTaskId: uuid("parent_task_id"),
  // The member that asked; null when a person asked.
  requestedByBotId: uuid("requested_by_bot_id"),
  // A stopped or failed task the person dealt with (Continue, Reassign or Cancel, or "continue"
  // typed in the group): it leaves the stopped work above the composer. Null while it waits there.
  settledAt: timestamp("settled_at", { withTimezone: true }),
  // Tasks in the same root tree that must end before this one starts. Their answers come with its request.
  dependsOn: uuid("depends_on").array().notNull().default(sql`'{}'::uuid[]`),
  resources: text("resources").array().notNull().default(sql`'{}'::text[]`),
  // The first time a ready task had to wait for a resource, ordered across the owner's channels.
  resourceWaitStartedAt: timestamp("resource_wait_started_at", { withTimezone: true }),
  // On a root task: the assignments and transfers its tree made since a person last continued it.
  assignmentCount: integer("assignment_count").notNull().default(0),
  // channel_transfer during the run: when the run ends, the task goes to this member with this request.
  pendingTransfer: jsonb("pending_transfer").$type<ChannelTaskTransfer>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  // One send asks each bot once; the operation id is the send's (channel_sends).
  unique("channel_tasks_operation_recipient_unique").on(table.userId, table.channelId, table.operationId, table.recipientBotId),
  unique("channel_tasks_scope_unique").on(table.id, table.channelId, table.userId),
  index("channel_tasks_request_idx").on(table.requestMessageId),
  check("channel_tasks_kind_check", oneOf(table.kind, CHANNEL_TASK_KINDS)),
  check("channel_tasks_root_initiator_check", oneOf(table.rootInitiator, INITIATOR_KINDS)),
  check("channel_tasks_parent_check", sql`(${table.kind} = 'request') = (${table.parentTaskId} is null)`),
  foreignKey({ name: "channel_tasks_parent_scope_fk", columns: [table.parentTaskId, table.channelId, table.userId], foreignColumns: [table.id, table.channelId, table.userId] }).onDelete("cascade"),
  foreignKey({ name: "channel_tasks_requester_scope_fk", columns: [table.requestedByBotId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  unique("channel_tasks_result_unique").on(table.resultMessageId),
  unique("channel_tasks_run_unique").on(table.executionThreadId, table.runId),
  foreignKey({ name: "channel_tasks_channel_scope_fk", columns: [table.channelId, table.userId], foreignColumns: [channels.id, channels.userId] }).onDelete("cascade"),
  foreignKey({ name: "channel_tasks_bot_scope_fk", columns: [table.recipientBotId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  foreignKey({
    name: "channel_tasks_request_scope_fk",
    columns: [table.requestMessageId, table.channelId, table.userId],
    foreignColumns: [channelMessages.id, channelMessages.channelId, channelMessages.userId],
  }).onDelete("cascade"),
  foreignKey({
    name: "channel_tasks_result_scope_fk",
    columns: [table.resultMessageId, table.channelId, table.userId],
    foreignColumns: [channelMessages.id, channelMessages.channelId, channelMessages.userId],
  }).onDelete("cascade"),
  foreignKey({
    name: "channel_tasks_thread_scope_fk",
    columns: [table.executionThreadId, table.userId, table.recipientBotId],
    foreignColumns: [threads.id, threads.userId, threads.botId],
  }).onDelete("cascade"),
  foreignKey({ name: "channel_tasks_run_fk", columns: [table.executionThreadId, table.runId], foreignColumns: [runs.threadId, runs.id] }).onDelete("cascade"),
  index("channel_tasks_dispatch_order_idx").on(table.channelId, table.recipientBotId, table.createdAt, table.id).where(sql`${table.status} = 'queued'`),
  index("channel_tasks_resource_wait_idx").on(table.userId, table.resourceWaitStartedAt, table.id)
    .where(sql`${table.status} = 'queued' and ${table.resourceWaitStartedAt} is not null`),
  index("channel_tasks_thread_idx").on(table.executionThreadId, table.requestSeq),
  check("channel_tasks_status_check", oneOf(table.status, CHANNEL_TASK_STATUSES)),
  check("channel_tasks_discard_reason_check", sql`${table.discardReason} is null or ${oneOf(table.discardReason, CHANNEL_TASK_DISCARD_REASONS)}`),
  check("channel_tasks_operation_id_check", sql`${table.operationId} ~ '^[A-Za-z0-9._:-]+$' and char_length(${table.operationId}) <= ${sql.raw(String(CHANNEL_OPERATION_ID_MAX_LENGTH))}`),
  check("channel_tasks_request_seq_check", sql`${table.requestSeq} >= 1`),
  check("channel_tasks_state_check", sql`
    (${table.status} = 'queued' and ${table.runId} is null and ${table.discardReason} is null and ${table.resultMessageId} is null) or
    (${table.status} = 'discarded' and ${table.discardReason} in ('recipient_unavailable', 'stopped', 'channel_archived') and ${table.runId} is null and ${table.resultMessageId} is null) or
    (${table.status} = 'admitted' and ${table.executionThreadId} is not null and ${table.runId} is not null and ${table.discardReason} is null) or
    (${table.status} = 'paused' and ${table.discardReason} = 'assignment_limit' and ${table.resultMessageId} is null) or
    (${table.status} = 'cancelled' and ${table.executionThreadId} is not null and ${table.runId} is not null and ${table.resultMessageId} is null and ${table.discardReason} is null) or
    (${table.status} in ('completed', 'failed', 'cancelled') and ${table.executionThreadId} is not null and ${table.runId} is not null and
      ((${table.resultMessageId} is not null and ${table.discardReason} is null) or (${table.resultMessageId} is null and ${table.discardReason} = 'result_unwritable')))`),
  check("channel_tasks_assignment_count_check", sql`${table.assignmentCount} >= 0`),
]);

/**
 * What a run stopped for: the run ended with RUN_FINISHED{interrupt}
 * and waits in waiting_input; the interrupt id is the AG-UI Interrupt.id. Answered by a new run
 * (resolved_by_run_id), dropped, or expired after expires_at. Holds no arguments: the tool call
 * is in messages, its fingerprint in external_effects. An external agent's own approval
 * (kind remote_approval, origin remote) keeps the agent's interrupt id, to answer it with, and no
 * effect (OwnBot runs nothing); the subagent columns place an interrupt raised inside a subagent.
 */
export const runInterrupts = pgTable(
  "run_interrupts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull(),
    botId: uuid("bot_id").notNull(),
    // The run that stopped.
    threadId: uuid("thread_id").notNull(),
    runId: uuid("run_id").notNull(),
    kind: text("kind").$type<InterruptKind>().notNull(),
    // Who raised the interrupt. A null origin on legacy rows means OwnBot.
    origin: text("origin").$type<InterruptOriginKind>(),
    // remote: the agent's own Interrupt.id, sent back in resume[]; never shown to a client.
    remoteInterruptId: text("remote_interrupt_id"),
    // Raised inside a subagent (AG-UI Interrupt.subagentRunId and the subagent's parents).
    subagentRunId: text("subagent_run_id"),
    parentSubagentRunId: text("parent_subagent_run_id"),
    parentToolCallId: text("parent_tool_call_id"),
    // The AG-UI Interrupt.reason sent: "tool_call" for approval_required, remote_approval and hand_off.
    reason: text("reason").notNull(),
    // hand_off: why the person does it themselves (PolicyDecision.reason), shown with the interrupt.
    handOffReason: text("hand_off_reason"),
    skillPreview: jsonb("skill_preview").$type<SkillApprovalPreview>(),
    toolCallId: text("tool_call_id"),
    // A connector tool's own name, shown with the approval: the call's name may be a shortened one.
    originalToolName: text("original_tool_name"),
    // The assistant message that carries the tool call (its parentMessageId).
    anchorMessageId: text("anchor_message_id").notNull(),
    effectId: uuid("effect_id"),
    status: text("status").$type<InterruptStatus>().notNull(),
    decision: text("decision").$type<InterruptDecision>(),
    question: jsonb("question").$type<InterruptQuestions>(),
    confirmBlock: jsonb("confirm_block").$type<ConfirmBlock>(),
    secretPrompt: jsonb("secret_prompt").$type<ProtectedSecretPrompt>(),
    answer: jsonb("answer").$type<InterruptQuestionAnswer>(),
    resolvedByRunId: uuid("resolved_by_run_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    // A user's pending approvals across threads, newest first.
    index("run_interrupts_user_id_status_created_at_idx").on(table.userId, table.status, table.createdAt),
    // A thread's open interrupts.
    index("run_interrupts_thread_id_status_idx").on(table.threadId, table.status),
    foreignKey({
      name: "run_interrupts_run_fk",
      columns: [table.threadId, table.runId],
      foreignColumns: [runs.threadId, runs.id],
    }).onDelete("cascade"),
    // Cascades for the same reason as external_effects_executed_run_fk.
    foreignKey({
      name: "run_interrupts_resolved_by_run_fk",
      columns: [table.threadId, table.resolvedByRunId],
      foreignColumns: [runs.threadId, runs.id],
    }).onDelete("cascade"),
    // Message ids are only unique within a thread.
    foreignKey({
      name: "run_interrupts_anchor_message_fk",
      columns: [table.anchorMessageId, table.threadId],
      foreignColumns: [messages.id, messages.threadId],
    }).onDelete("cascade"),
    foreignKey({
      name: "run_interrupts_effect_id_fk",
      columns: [table.effectId],
      foreignColumns: [externalEffects.id],
    }),
    check("run_interrupts_kind_check", oneOf(table.kind, INTERRUPT_KINDS)),
    check("run_interrupts_status_check", oneOf(table.status, INTERRUPT_STATUSES)),
    check("run_interrupts_decision_check", oneOf(table.decision, INTERRUPT_DECISIONS)),
    // A decision or a question answer exactly when resolved; legacy decisions remain valid.
    check("run_interrupts_resolved_decision_check", sql`(${table.status} = 'resolved') = (${table.decision} is not null or (${table.kind} = 'question' and ${table.answer} is not null))`),
    check("run_interrupts_resolved_at_check", sql`(${table.status} = 'pending') = (${table.resolvedAt} is null)`),
    check(
      "run_interrupts_pending_unanswered_check",
      sql`${table.status} <> 'pending' or ${table.resolvedByRunId} is null`,
    ),
    // An approval is always about one tool call.
    check(
      "run_interrupts_approval_tool_call_check",
      sql`${table.kind} not in ('approval_required', 'remote_approval', 'hand_off') or ${table.toolCallId} is not null`,
    ),
    // A hand-off always says why; nothing else carries a hand-off reason.
    check("run_interrupts_hand_off_reason_check", sql`(${table.kind} = 'hand_off') = (${table.handOffReason} is not null)`),
    check("run_interrupts_origin_check", oneOf(table.origin, INTERRUPT_ORIGINS)),
    // A remote interrupt always keeps the agent's id, and only a remote one has one (a legacy OwnBot row,
    // origin null, passes: the check is null).
    check(
      "run_interrupts_remote_id_check",
      sql`(${table.origin} = 'remote') = (${table.remoteInterruptId} is not null)`,
    ),
    // OwnBot's approval has an effect; the agent's own never has one.
    check(
      "run_interrupts_remote_no_effect_check",
      sql`${table.kind} <> 'remote_approval' or (${table.origin} = 'remote' and ${table.effectId} is null)`,
    ),
    // One row per agent interrupt of a run.
    uniqueIndex("run_interrupts_remote_interrupt_unique")
      .on(table.threadId, table.runId, table.remoteInterruptId)
      .where(sql`${table.remoteInterruptId} is not null`),
  ],
);

/**
 * A user's secrets, sealed by packages/adapters before they get here: this package
 * never sees a value or a key. `ciphertext` holds salt, iv, tag and data, as rakazo's does. No
 * preview of the value is kept.
 */
export const secrets = pgTable(
  "secrets",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    ciphertext: text("ciphertext").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (table) => [
    // Target of mcp_servers' (secret_id, user_id) foreign key.
    unique("secrets_id_user_id_unique").on(table.id, table.userId),
    unique("secrets_user_id_name_unique").on(table.userId, table.name),
  ],
);

/**
 * One row, holding no secret: the key opens it or it is not this database's key, which is how a wrong
 * key is found at startup rather than at the first read.
 */
export const secretKeyCanary = pgTable(
  "secret_key_canary",
  {
    id: integer("id").primaryKey().default(1),
    ciphertext: text("ciphertext").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check("secret_key_canary_single_row_check", sql`${table.id} = 1`)],
);

export const websiteLogins = pgTable("website_logins", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  name: text("name").notNull(),
  origin: text("origin").notNull(),
  fields: jsonb("fields").$type<{ label: string; hidden: boolean }[]>().notNull(),
  ciphertext: text("ciphertext").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
}, (table) => [
  foreignKey({ name: "website_logins_bot_user_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  unique("website_logins_user_bot_name_unique").on(table.userId, table.botId, table.name),
]);

export const apiKeys = pgTable("api_keys", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  name: text("name").notNull(),
  label: text("label").notNull(),
  origin: text("origin").notNull(),
  auth: jsonb("auth").$type<ApiKeyAuth>().notNull(),
  ciphertext: text("ciphertext").notNull(),
  revision: integer("revision").notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
}, (table) => [
  foreignKey({ name: "api_keys_bot_user_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  unique("api_keys_id_user_unique").on(table.id, table.userId),
  unique("api_keys_user_name_unique").on(table.userId, table.name),
  index("api_keys_bot_user_idx").on(table.botId, table.userId),
  check("api_keys_positive_revision", sql`${table.revision} > 0`),
]);

export const apiKeyBots = pgTable("api_key_bots", {
  keyId: uuid("key_id").notNull(),
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
}, (table) => [
  primaryKey({ columns: [table.keyId, table.botId] }),
  foreignKey({ name: "api_key_bots_key_user_fk", columns: [table.keyId, table.userId], foreignColumns: [apiKeys.id, apiKeys.userId] }).onDelete("cascade"),
  foreignKey({ name: "api_key_bots_bot_user_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  index("api_key_bots_bot_user_idx").on(table.botId, table.userId),
]);

/**
 * A user's MCP servers. The slug is fixed at creation: tool names and policy rules
 * are written with it. Revision counts changes: a tool list or an approval is about one revision.
 * Every endpoint is checked against MCP_ORIGINS when stored and again before each dial. A secret in
 * use cannot be deleted, and the composite key keeps it the same user's.
 */
export const mcpServers = pgTable(
  "mcp_servers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    transport: text("transport").$type<McpTransport | "retired_stdio">().notNull(),
    // Null for retired stdio rows (mcp_servers_transport_shape_check).
    endpoint: text("endpoint"),
    // Historical catalog key retained for retired stdio rows.
    stdioProfile: text("stdio_profile"),
    enabled: boolean("enabled").notNull().default(true),
    revision: integer("revision").notNull().default(1),
    secretId: uuid("secret_id"),
    secretHeader: text("secret_header"),
    memberCredentialHeader: text("member_credential_header"),
    shareOwnerCredential: boolean("share_owner_credential").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "mcp_servers_secret_id_user_id_fk",
      columns: [table.secretId, table.userId],
      foreignColumns: [secrets.id, secrets.userId],
    }).onDelete("no action"),
    index("mcp_servers_secret_id_idx").on(table.secretId),
    check("mcp_servers_owner_credential_check", sql`not ${table.shareOwnerCredential} or ${table.secretId} is not null`),
    check("mcp_servers_secret_pair_check", sql`(${table.secretId} is null) = (${table.secretHeader} is null)`),
    unique("mcp_servers_user_id_slug_unique").on(table.userId, table.slug),
    // Target of bot_mcp_servers' (server_id, user_id) foreign key.
    unique("mcp_servers_id_user_id_unique").on(table.id, table.userId),
    check("mcp_servers_transport_check", oneOf(table.transport, [...MCP_TRANSPORTS, "retired_stdio"])),
    check("mcp_servers_slug_check", sql`${table.slug} ~ '^[a-z0-9]([a-z0-9_-]{0,22}[a-z0-9-])?$' and position('__' in ${table.slug}) = 0`),
    check("mcp_servers_revision_check", sql`${table.revision} >= 1`),
    // Retired stdio rows are disabled and retain their historical shape.
    check(
      "mcp_servers_transport_shape_check",
      sql`case when ${table.transport} = 'retired_stdio' then not ${table.enabled} and ${table.endpoint} is null and ${table.stdioProfile} is not null and ${table.secretId} is null else ${table.endpoint} is not null and ${table.stdioProfile} is null end`,
    ),
  ],
);

export const mcpMemberCredentials = pgTable("mcp_member_credentials", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  serverId: uuid("server_id").notNull().references(() => mcpServers.id, { onDelete: "cascade" }),
  id: uuid("id").notNull(),
  ciphertext: text("ciphertext").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
}, (table) => [
  primaryKey({ columns: [table.userId, table.serverId] }),
  index("mcp_member_credentials_server_id_idx").on(table.serverId),
]);

/**
 * What a bot may use of a host server. user_id scopes the bot configuration.
 * allowed_tools holds the server's own tool names.
 */
export const botMcpServers = pgTable(
  "bot_mcp_servers",
  {
    userId: uuid("user_id").notNull(),
    botId: uuid("bot_id").notNull(),
    serverId: uuid("server_id").notNull(),
    allowAllTools: boolean("allow_all_tools").notNull().default(false),
    allowedTools: text("allowed_tools").array().notNull().default(sql`'{}'::text[]`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.botId, table.serverId] }),
    index("bot_mcp_servers_server_id_idx").on(table.serverId),
    foreignKey({
      name: "bot_mcp_servers_bot_id_user_id_fk",
      columns: [table.botId, table.userId],
      foreignColumns: [bots.id, bots.userId],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.serverId],
      foreignColumns: [mcpServers.id],
    }).onDelete("cascade"),
  ],
);

/**
 * A stdio server's secret bindings: which of the user's secrets its child
 * gets, under which environment name. Never a value; both foreign keys carry user_id, so a binding can
 * only join a user's own server and own secret (a bound secret cannot be deleted).
 */
export const mcpStdioBindings = pgTable(
  "mcp_stdio_bindings",
  {
    userId: uuid("user_id").notNull(),
    serverId: uuid("server_id").notNull(),
    envName: text("env_name").notNull(),
    secretId: uuid("secret_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: "mcp_stdio_bindings_pk", columns: [table.serverId, table.envName] }),
    foreignKey({ name: "mcp_stdio_bindings_server_id_user_id_fk", columns: [table.serverId, table.userId], foreignColumns: [mcpServers.id, mcpServers.userId] }).onDelete("cascade"),
    foreignKey({ name: "mcp_stdio_bindings_secret_id_user_id_fk", columns: [table.secretId, table.userId], foreignColumns: [secrets.id, secrets.userId] }).onDelete("no action"),
    index("mcp_stdio_bindings_secret_id_idx").on(table.secretId),
    check("mcp_stdio_bindings_env_name_check", sql`${table.envName} ~ '^[A-Z][A-Z0-9_]{0,63}$'`),
  ],
);

/**
 * One open connect flow of a managed connector. Verifier mode: only the SHA-256 of the
 * state is stored (a bearer value in a URL and a cookie), with the connector's link until the flow is
 * claimed. Reconcile mode: no state and no link; created_at is the time an account must be newer than.
 */
export const connectionConnectStates = pgTable(
  "connection_connect_states",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    connectorId: text("connector_id").$type<ConnectorId>().notNull(),
    app: text("app").notNull(),
    stateHash: text("state_hash"),
    redirectUrl: text("redirect_url"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("connection_connect_states_state_hash_unique").on(table.stateHash),
    index("connection_connect_states_user_id_idx").on(table.userId),
    check("connection_connect_states_connector_check", oneOf(table.connectorId, CONNECTOR_IDS)),
    // One open reconcile flow per user, connector and app (a begin replaces it). Expiry is checked in code.
    uniqueIndex("connection_connect_states_open_pending_unique")
      .on(table.userId, table.connectorId, table.app)
      .where(sql`${table.stateHash} is null and ${table.usedAt} is null`),
  ],
);

/**
 * A user's account with one app through a managed connector (rakazo Connection); the connector holds its
 * tokens. The row outlives a revoke so that the revision keeps counting: an approval is about one
 * revision. A revoked row keeps the external account id only until the connector has deleted it.
 */
export const connections = pgTable(
  "connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    connectorId: text("connector_id").$type<ConnectorId>().notNull(),
    app: text("app").notNull(),
    externalAccountId: text("external_account_id"),
    status: text("status").$type<ConnectionStatus>().notNull(),
    revision: integer("revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("connections_user_connector_app_unique").on(table.userId, table.connectorId, table.app),
    // Target of bot_connection_grants' (connection_id, user_id) foreign key.
    unique("connections_id_user_id_unique").on(table.id, table.userId),
    check("connections_connector_check", oneOf(table.connectorId, CONNECTOR_IDS)),
    check("connections_status_check", oneOf(table.status, CONNECTION_STATUSES)),
    check("connections_active_account_check", sql`${table.status} <> 'active' or ${table.externalAccountId} is not null`),
    check("connections_revision_check", sql`${table.revision} >= 1`),
  ],
);

/** What a bot may use of a connection. Both foreign keys carry user_id: a grant joins only a user's own. */
export const botConnectionGrants = pgTable(
  "bot_connection_grants",
  {
    userId: uuid("user_id").notNull(),
    botId: uuid("bot_id").notNull(),
    connectionId: uuid("connection_id").notNull(),
    allowAllTools: boolean("allow_all_tools").notNull().default(false),
    allowedTools: text("allowed_tools").array().notNull().default(sql`'{}'::text[]`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.botId, table.connectionId] }),
    index("bot_connection_grants_connection_id_idx").on(table.connectionId),
    foreignKey({ name: "bot_connection_grants_bot_id_user_id_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
    foreignKey({ name: "bot_connection_grants_connection_id_user_id_fk", columns: [table.connectionId, table.userId], foreignColumns: [connections.id, connections.userId] }).onDelete("cascade"),
  ],
);

/** Durable desired queue state. A cancellation remains as a revisioned tombstone. */
export const jobOutbox = pgTable("job_outbox", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  key: text("key").notNull(),
  operation: text("operation").$type<"enqueue" | "cancel">().notNull(),
  job: jsonb("job").$type<import("@ownbot/contracts").BackgroundJob>().notNull(),
  revision: integer("revision").notNull().default(1),
  publishedRevision: integer("published_revision"),
  availableAt: timestamp("available_at", { withTimezone: true }).notNull(),
  maxAttempts: integer("max_attempts").notNull().default(10),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("job_outbox_user_key_unique").on(table.userId, table.key),
  index("job_outbox_scan_idx").on(table.createdAt, table.id),
  index("job_outbox_pending_idx").on(table.createdAt, table.id)
    .where(sql`${table.publishedRevision} is distinct from ${table.revision}`),
  check("job_outbox_operation_check", sql`${table.operation} in ('enqueue', 'cancel')`),
  check("job_outbox_revision_check", sql`${table.revision} > 0 and (${table.publishedRevision} is null or ${table.publishedRevision} between 1 and ${table.revision})`),
  check("job_outbox_attempts_check", sql`${table.maxAttempts} between 1 and 25`),
  check("job_outbox_scope_check", sql`left(${table.key}, 37) = ${table.userId}::text || ':' and ${table.job}->'payload'->>'userId' = ${table.userId}::text`),
]);

export type ConnectionRow = typeof connections.$inferSelect;
export type BotConnectionGrantRow = typeof botConnectionGrants.$inferSelect;
export type SecretRow = typeof secrets.$inferSelect;
export type McpServerRow = typeof mcpServers.$inferSelect;
export type BotMcpServerRow = typeof botMcpServers.$inferSelect;
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Bot = typeof bots.$inferSelect;
export type Thread = typeof threads.$inferSelect;
export type NewThread = typeof threads.$inferInsert;
export type Message = Omit<typeof messages.$inferSelect, "contextSeq" | "remoteSurfaceKey" | "remoteSurfaceWireId">;
export type NewMessage = typeof messages.$inferInsert;
export type Event = typeof events.$inferSelect;
export type NewEvent = typeof events.$inferInsert;
export type Run = typeof runs.$inferSelect;
export type NewRun = typeof runs.$inferInsert;
export type NewUsageRecord = typeof usageRecords.$inferInsert;
/**
 * A bot's sandbox computer: one row per (user, bot), never a token or an endpoint.
 * A claim bumps `fence` (the computer refuses an authority with a lower one) and holds the lifecycle
 * lease; starting from stopped/error or another provider bumps `generation` (a new container and
 * token). `dirty`: a command left processes running, so the computer is removed when released.
 */
export const botComputers = pgTable(
  "bot_computers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull(),
    botId: uuid("bot_id").notNull(),
    providerKind: text("provider_kind").$type<ComputerProviderKind>().notNull(),
    providerRef: text("provider_ref"),
    state: text("state").$type<ComputerState>().notNull().default("stopped"),
    firewallRequired: boolean("firewall_required").notNull().default(false),
    generation: integer("generation").notNull().default(0),
    fence: integer("fence").notNull().default(0),
    leaseOwner: uuid("lease_owner"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    dirty: boolean("dirty").notNull().default(false),
    sessionCapacity: integer("session_capacity"),
    revocationPending: boolean("revocation_pending").notNull().default(false),
    workspacePending: boolean("workspace_pending").notNull().default(false),
    workspaceRevision: integer("workspace_revision").notNull().default(0),
    workspaceCheckpointAt: timestamp("workspace_checkpoint_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("bot_computers_user_bot_unique").on(table.userId, table.botId),
    index("bot_computers_reap_idx").on(table.state, table.lastUsedAt),
    foreignKey({ columns: [table.botId], foreignColumns: [bots.id] }).onDelete("cascade"),
    foreignKey({ columns: [table.userId], foreignColumns: [users.id] }).onDelete("cascade"),
    check("bot_computers_state_check", oneOf(table.state, COMPUTER_STATES)),
    // Keep persisted provider names aligned with the sandbox lifecycle.
    check("bot_computers_provider_kind_check", oneOf(table.providerKind, COMPUTER_PROVIDER_KINDS)),
    check("bot_computers_generation_check", sql`${table.generation} >= 0 and ${table.fence} >= 0`),
    check("bot_computers_lease_check", sql`(${table.leaseOwner} is null) = (${table.leaseUntil} is null)`),
  ],
);

/** Live operations sharing one computer. Rows carry its epoch and never raise the fence. */
export const botComputerSessions = pgTable("bot_computer_sessions", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  generation: integer("generation").notNull(),
  fence: integer("fence").notNull(),
  lane: text("lane").$type<ComputerSessionLane>().notNull(),
  runId: uuid("run_id"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
}, (table) => [
  foreignKey({ columns: [table.userId, table.botId], foreignColumns: [botComputers.userId, botComputers.botId] }).onDelete("cascade"),
  index("bot_computer_sessions_scope_idx").on(table.userId, table.botId, table.leaseUntil),
]);

/** A run's hold between operations and the current operation's bounded lease. */
export const botComputerResources = pgTable("bot_computer_resources", {
  userId: uuid("user_id").notNull(),
  botId: uuid("bot_id").notNull(),
  resource: text("resource").$type<ComputerResource>().notNull(),
  generation: integer("generation").notNull(),
  threadId: uuid("thread_id").notNull(),
  runId: uuid("run_id").notNull(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull(),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  operationId: uuid("operation_id"),
  // Null before the first handoff. After a handoff tools record which views are fresh.
  confirmedViews: text("confirmed_views").array(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.botId, table.resource] }),
  foreignKey({ columns: [table.userId, table.botId], foreignColumns: [botComputers.userId, botComputers.botId] }).onDelete("cascade"),
  check("bot_computer_resources_lease_check", sql`(${table.operationId} is null) = (${table.leaseUntil} is null)`),
]);

/**
 * A bot's sandbox network allowlist: the owner's exact hosts and
 * whether the network is on. No row is the default (off, nothing allowed, revision 1); every change
 * bumps the revision, which replaces the bot's egress proxy. Hosts are validated by contracts
 * (EgressHostSchema) before they are written.
 */
export const botSandboxEgress = pgTable(
  "bot_sandbox_egress",
  {
    userId: uuid("user_id").notNull(),
    botId: uuid("bot_id").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    hosts: jsonb("hosts").$type<string[]>().notNull().default([]),
    revision: integer("revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: "bot_sandbox_egress_pk", columns: [table.userId, table.botId] }),
    foreignKey({ name: "bot_sandbox_egress_bot_id_user_id_fk", columns: [table.botId, table.userId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
    check("bot_sandbox_egress_revision_check", sql`${table.revision} >= 1`),
    check("bot_sandbox_egress_hosts_check", sql`jsonb_typeof(${table.hosts}) = 'array' and jsonb_array_length(${table.hosts}) <= ${sql.raw(String(SANDBOX_EGRESS_MAX_HOSTS))}`),
  ],
);

export type BotComputerRow = typeof botComputers.$inferSelect;
export type BotSandboxEgressRow = typeof botSandboxEgress.$inferSelect;
export type PolicyRuleRow = typeof policyRules.$inferSelect;
export type TeamPolicyRuleRow = typeof teamPolicyRules.$inferSelect;
export type PolicyBoundaryRow = typeof policyBoundaries.$inferSelect;
export type PolicySettingsRow = typeof policySettings.$inferSelect;
export type ApprovalPreferencesRow = typeof approvalPreferences.$inferSelect;
export type AuditEvent = typeof auditEvents.$inferSelect;
export type NewAuditEvent = typeof auditEvents.$inferInsert;
export type ExternalEffect = typeof externalEffects.$inferSelect;
export type RunInterrupt = typeof runInterrupts.$inferSelect;

export const tasks = pgTable("tasks", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  botId: uuid("bot_id").notNull(),
  // A member can use a granted bot while the execution thread remains the member's.
  botOwnerId: uuid("bot_owner_id").notNull(),
  title: text("title").notNull(),
  brief: text("brief").notNull(),
  state: text("state").$type<Task["state"]>().notNull().default("open"),
  source: text("source").$type<Task["source"]>().notNull(),
  executionThreadId: uuid("execution_thread_id").notNull().unique(),
  originThreadId: uuid("origin_thread_id"),
  originThreadUserId: uuid("origin_thread_user_id"),
  scheduleId: uuid("schedule_id").references(() => schedules.id, { onDelete: "set null" }),
  suggestedByBotId: uuid("suggested_by_bot_id").references(() => bots.id, { onDelete: "set null" }),
  summary: text("summary"),
  requestedContinueRunId: uuid("requested_continue_run_id"),
  requestedContinueAt: timestamp("requested_continue_at", { withTimezone: true }),
  requestedContinueNote: text("requested_continue_note"),
  continueAt: timestamp("continue_at", { withTimezone: true }),
  continueNote: text("continue_note"),
  continueAfterInterruption: boolean("continue_after_interruption").notNull().default(false),
  automaticRunId: uuid("automatic_run_id"),
  continuationCount: integer("continuation_count").notNull().default(0),
  noProgressCount: integer("no_progress_count").notNull().default(0),
  continuationPause: text("continuation_pause").$type<"limit" | "no_progress">(),
  seenAt: timestamp("seen_at", { withTimezone: true }),
  lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
}, (table) => [
  unique("tasks_update_scope_unique").on(table.id, table.userId, table.executionThreadId),
  foreignKey({ name: "tasks_bot_scope_fk", columns: [table.botId, table.botOwnerId], foreignColumns: [bots.id, bots.userId] }).onDelete("cascade"),
  foreignKey({ name: "tasks_thread_scope_fk", columns: [table.executionThreadId, table.userId, table.botId], foreignColumns: [threads.id, threads.userId, threads.botId] }).onDelete("cascade"),
  foreignKey({ name: "tasks_origin_thread_scope_fk", columns: [table.originThreadId, table.originThreadUserId], foreignColumns: [threads.id, threads.userId] }).onDelete("set null"),
  index("tasks_origin_thread_idx").on(table.originThreadId, table.originThreadUserId),
  check("tasks_origin_owner_check", sql`(${table.originThreadId} is null and ${table.originThreadUserId} is null)
    or (${table.originThreadId} is not null and ${table.originThreadUserId} is not null and ${table.originThreadUserId} = ${table.userId})`),
  index("tasks_user_activity_idx").on(table.userId, table.lastActivityAt.desc(), table.id),
  check("tasks_state_check", oneOf(table.state, TASK_STATES)),
  check("tasks_source_check", oneOf(table.source, TASK_SOURCES)),
  check("tasks_title_check", sql`char_length(${table.title}) between 1 and 200`),
  check("tasks_brief_check", sql`char_length(${table.brief}) between 1 and 20000`),
  check("tasks_summary_check", sql`char_length(${table.summary}) <= 2000`),
  check("tasks_continue_request_check", sql`(${table.requestedContinueAt} is null) = (${table.requestedContinueRunId} is null)
    and (${table.requestedContinueAt} is null) = (${table.requestedContinueNote} is null)
    and char_length(${table.requestedContinueNote}) between 1 and ${sql.raw(String(TASK_CONTINUE_NEXT_LIMIT))}`),
  check("tasks_continue_pending_check", sql`(${table.continueAt} is null) = (${table.continueNote} is null)
    and (${table.continueAt} is not null or not ${table.continueAfterInterruption})
    and (${table.continueAt} is null or ${table.continuationPause} is null)
    and char_length(${table.continueNote}) between 1 and ${sql.raw(String(TASK_CONTINUE_NEXT_LIMIT))}`),
  check("tasks_continue_count_check", sql`${table.continuationCount} between 0 and ${sql.raw(String(TASK_CONTINUATION_LIMIT))}
    and ${table.noProgressCount} between 0 and ${sql.raw(String(TASK_NO_PROGRESS_LIMIT))}
    and ${table.noProgressCount} <= ${table.continuationCount}`),
  check("tasks_continue_pause_check", oneOf(table.continuationPause, ["limit", "no_progress"])),
]);

export const taskUpdates = pgTable("task_updates", {
  id: uuid("id").primaryKey().defaultRandom(),
  taskId: uuid("task_id").notNull(),
  userId: uuid("user_id").notNull(),
  executionThreadId: uuid("execution_thread_id").notNull(),
  kind: text("kind").$type<(typeof TASK_UPDATE_KINDS)[number]>().notNull(),
  text: text("text").notNull(),
  runId: uuid("run_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ name: "task_updates_task_scope_fk", columns: [table.taskId, table.userId, table.executionThreadId], foreignColumns: [tasks.id, tasks.userId, tasks.executionThreadId] }).onDelete("cascade"),
  foreignKey({ name: "task_updates_run_scope_fk", columns: [table.executionThreadId, table.runId], foreignColumns: [runs.threadId, runs.id] }).onDelete("cascade"),
  index("task_updates_task_created_idx").on(table.userId, table.taskId, table.createdAt.desc(), table.id),
  check("task_updates_kind_check", oneOf(table.kind, TASK_UPDATE_KINDS)),
  check("task_updates_text_check", sql`char_length(${table.text}) between 1 and 20000`),
]);
