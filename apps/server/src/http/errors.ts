import { SandboxUnavailableError } from "@ownbot/adapter-kit";
import { TaskError } from "../services/tasks.ts";
import { ThreadError } from "../services/threads.ts";
import { VoiceError } from "../services/voice.ts";
import { ChatUploadError } from "../services/artifacts.ts";
import { BotError } from "../services/bots.ts";
import { BotTemplateError } from "../services/bot-templates.ts";
import { BotMemoryError } from "../services/bot-memories.ts";
import { SkillError } from "../services/skills.ts";
import { SkillLearningError } from "../services/skill-learning.ts";
import { MessagingMemoryNotFoundError } from "../services/messaging.ts";
import { ProviderSettingsError } from "../services/provider-settings.ts";
import { PolicyRuleError } from "../services/policy-rules.ts";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { SecretStoreError, VoiceProviderError, type SecretStoreErrorCode } from "@ownbot/adapters";
import { ArtifactError, ProviderTransactionBusyError, IsolationError, RunIdTakenError, ThreadBusyError } from "@ownbot/db";
import { RunInputError } from "@ownbot/runner/agui/run-input.ts";
import { RunRefusedError, ThreadArchivedError, ThreadBotMismatchError } from "@ownbot/runner/executor/run-executor.ts";
import { ConnectionError, type ConnectionErrorCode } from "../services/connections.ts";
import { McpServerError, type McpServerErrorCode } from "../services/mcp-servers.ts";
import { SandboxEgressError } from "../services/sandbox-egress.ts";
import { SandboxScreenError } from "../services/sandbox-screen.ts";
import { TeachTaskError } from "../services/teach-task.ts";
import { ScheduleError } from "@ownbot/runner/services/schedules.ts";
import { ChannelError } from "@ownbot/runner/services/channels.ts";
import { RoutineHookError, type RoutineHookErrorCode } from "../services/routine-hooks.ts";
import { RunRequestError } from "../services/run-requests.ts";
import { AuthRequestError } from "../auth/errors.ts";
import { HostMembershipError } from "../services/host-membership.ts";
import { OffboardingCleanupPendingSchema } from "@ownbot/contracts";
import { ActorAccessRevokedError, OffboardingCleanupError } from "@ownbot/db";
import { PeopleError } from "../services/people.ts";
import { AuditError } from "../services/audit.ts";
import { ApprovalError } from "../services/approvals.ts";
import { BoundaryError } from "../services/boundaries.ts";
import { SearchError } from "../services/search.ts";
import { UserComputerNotFoundError } from "../services/user-computers.ts";
import { logEvent } from "@ownbot/runner/logging/logger.ts";

const REQUEST_ERROR_STATUS = {
  invalid_json: 400,
  invalid_body: 400,
  protected_transport_required: 400,
  invalid_endpoint_url: 400,
  invalid_after: 400,
  invalid_format: 400,
  invalid_query: 400,
  unknown_tool: 400,
  unknown_emoji: 400,
  unknown_interrupt: 400,
  unknown_action: 400,
  invalid_action_values: 400,
  not_found: 404,
  bot_archived: 409,
  bot_changed: 409,
  thread_archived: 409,
  thread_inbox: 409,
  run_not_active: 409,
  run_finished: 409,
  thread_idle: 409,
  message_conflict: 409,
  message_not_queued: 409,
  steer_unavailable: 409,
  compaction_unsupported: 409,
  stale_surface: 409,
  idempotency_conflict: 409,
  body_too_large: 413,
  rate_limit: 429,
  invalid_voice_audio: 400,
  voice_disabled: 409,
} as const;

export type RequestErrorCode = keyof typeof REQUEST_ERROR_STATUS;
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 411 | 413 | 429 | 502 | 503 | 507;

const MCP_SERVER_ERROR_STATUS: Readonly<Record<McpServerErrorCode, ErrorStatus>> = {
  not_found: 404,
  invalid_endpoint_url: 400,
  mcp_server_limit: 409,
  mcp_slug_taken: 409,
  bot_archived: 409,
};

const CONNECTION_ERROR_STATUS: Readonly<Record<ConnectionErrorCode, ErrorStatus>> = {
  not_found: 404,
  app_not_allowed: 400,
  connect_failed: 502,
  connector_unavailable: 503,
  bot_archived: 409,
};

const ROUTINE_HOOK_ERROR_STATUS: Readonly<Record<RoutineHookErrorCode, ErrorStatus>> = {
  not_found: 404,
  unauthorized: 401,
  hook_configured: 409,
  hook_not_configured: 409,
  replay: 409,
  rate_limit: 429,
  body_too_large: 413,
  length_required: 411,
};

const CHANNEL_ERROR_STATUS: Readonly<Record<ChannelError["code"], ErrorStatus>> = {
  not_found: 404,
  bot_archived: 409,
  bot_not_local: 409,
  channel_member_limit: 409,
  channel_memory_limit: 409,
  not_channel_member: 409,
  operation_conflict: 409,
  channel_archived: 409,
  reply_not_found: 409,
  lead_not_member: 409,
  task_ended: 409,
  lead_required: 409,
  task_not_stopped: 409,
  already_asked: 409,
};

const SECRET_ERROR_STATUS: Readonly<Record<SecretStoreErrorCode, ErrorStatus>> = {
  not_found: 404,
  secret_limit: 409,
  secret_name_taken: 409,
  secret_in_use: 409,
  secrets_unavailable: 503,
};

/**
 * A refusal a route throws before it makes a response: app.onError answers `{error: code, ...details}`.
 * not_found is also every id the actor does not own, so it never tells whether the thing exists.
 */
export class RequestError extends Error {
  constructor(
    readonly code: RequestErrorCode,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
    this.name = "RequestError";
  }
}

export type MappedHttpError =
  | { kind: "response"; response: Response }
  | { kind: "json"; status: ErrorStatus; body: { error: string } & Record<string, unknown> };

/**
 * The server log's line for a request it refused: the specific reason lives here, since the web shows a
 * person only that something went wrong. The route pattern, never the path (a path may hold a state
 * token); a refused body's field names, never its values.
 */
export function logRequestRefused(c: Context, mapped: MappedHttpError): void {
  if (mapped.kind === "response") {
    logEvent({ event: "http.request_refused", method: c.req.method, route: c.req.routePath, status: mapped.response.status, code: "http_exception" });
    return;
  }
  const { error: code, reason, issues } = mapped.body;
  const fields = Array.isArray(issues) ? issues.flatMap((issue) => (typeof issue?.path === "string" ? [issue.path] : [])) : [];
  logEvent({
    event: "http.request_refused",
    method: c.req.method,
    route: c.req.routePath,
    status: mapped.status,
    code,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(fields.length > 0 ? { fields } : {}),
  });
}

const json = (status: ErrorStatus, body: { error: string } & Record<string, unknown>): MappedHttpError => ({ kind: "json", status, body });

/**
 * The response to an error thrown before a response was made, or null for an error with none: the
 * caller answers that one with an opaque 500. Errors of runs that already stream (runtime, executor,
 * gateway, tools) are not mapped here: the executor turns them into the run's terminal.
 */
export function mapHttpError(error: unknown): MappedHttpError | null {
  if (error instanceof VoiceProviderError) {
    return json(error.code === "voice_endpoint_not_allowed" ? 400 : 502, { error: error.code });
  }
  if (error instanceof ArtifactError) {
    const status = { not_found: 404, storage_unavailable: 503, insufficient_space: 507, too_large: 413, too_many_files: 400, invalid_name: 400, unsupported_type: 400 } as const;
    return json(status[error.code], { error: error.code });
  }
  if (error instanceof SandboxUnavailableError && (error.reason === "kubernetes_cli_signin_unavailable" || error.reason === "kubernetes_takeover_unavailable")) {
    return json(503, { error: error.reason, message: error.message });
  }
  if (error instanceof ProviderTransactionBusyError) return json(409, { error: "provider_conflict" });
  if (error instanceof ProviderSettingsError) {
    const status = error.code === "not_found" ? 404 : error.code === "provider_conflict" ? 409 : 503;
    return { kind: "json", status, body: { error: error.code } };
  }
  if (error instanceof SearchError) return json(400, { error: "invalid_query" });
  if (error instanceof AuditError || error instanceof UserComputerNotFoundError) return json(404, { error: "not_found" });
  if (error instanceof BoundaryError) return json(error.code === "not_found" ? 404 : error.code === "boundary_limit" ? 409 : 400, { error: error.code, ...(error.reason ? { reason: error.reason } : {}) });
  if (error instanceof ApprovalError) return json(error.code === "not_found" ? 404 : 409, { error: error.code });
  if (error instanceof AuthRequestError) return json(error.code === "unauthorized" ? 401 : 403, { error: error.code });
  if (error instanceof HostMembershipError) return json(error.code === "not_found" ? 404 : 409, { error: error.code });
  if (error instanceof ActorAccessRevokedError) return json(404, { error: "not_found" });
  if (error instanceof OffboardingCleanupError) return json(503, OffboardingCleanupPendingSchema.parse({ error: "offboarding_cleanup_pending" }));
  if (error instanceof PeopleError) return json(error.code === "not_found" ? 404 : 409, { error: error.code });
  if (error instanceof RoutineHookError) return json(ROUTINE_HOOK_ERROR_STATUS[error.code], { error: error.code });
  if (error instanceof ScheduleError) return json(error.code === "not_found" ? 404 : error.code === "forbidden" ? 403 : error.code === "schedule_limit" || error.code === "duplicate_name" ? 409 : 400, { error: error.code, ...(error.reason ? { reason: error.reason } : {}) });
  if (error instanceof HTTPException) return { kind: "response", response: error.getResponse() };
  if (error instanceof ThreadError || error instanceof VoiceError || error instanceof ChatUploadError) {
    return json(REQUEST_ERROR_STATUS[error.code], { error: error.code });
  }
  if (error instanceof TaskError) return json(error.code === "not_found" ? 404 : 409, { error: error.code });
  if (error instanceof ChannelError) return json(CHANNEL_ERROR_STATUS[error.code], { error: error.code });
  if (error instanceof MessagingMemoryNotFoundError) return json(404, { error: "not_found" });
  if (error instanceof BotMemoryError) {
    const status = { not_found: 404, bot_archived: 409, memory_limit: 409, memory_duplicate: 409, essential_budget: 409 } as const;
    return json(status[error.code], { error: error.code });
  }
  if (error instanceof SkillError) {
    const status = error.code === "not_found" ? 404 : error.code === "invalid_skill" ? 400 : 409;
    return json(status, { error: error.code, ...(error.reason ? { reason: error.reason } : {}) });
  }
  if (error instanceof SkillLearningError) {
    const status = { not_found: 404, forbidden: 403, skill_save_conflict: 409 } as const;
    return json(status[error.code], { error: error.code });
  }
  if (error instanceof PolicyRuleError) return json(REQUEST_ERROR_STATUS[error.code], { error: error.code });
  if (error instanceof BotTemplateError) return json(error.status, { error: error.message, problems: error.problems });
  if (error instanceof BotError || error instanceof RequestError || error instanceof RunRequestError) {
    return json(REQUEST_ERROR_STATUS[error.code], { error: error.code, ...error.details });
  }
  if (error instanceof McpServerError) {
    return json(MCP_SERVER_ERROR_STATUS[error.code], { error: error.code, ...error.details });
  }
  if (error instanceof ConnectionError) return json(CONNECTION_ERROR_STATUS[error.code], { error: error.code });
  if (error instanceof SandboxEgressError) {
    const status = { not_found: 404, bot_archived: 409, sandbox_stop_failed: 503, web_visits_unavailable: 503 } as const;
    return json(status[error.code], { error: error.code });
  }
  if (error instanceof SandboxScreenError) {
    const status = { not_found: 404, screen_unavailable: 503, too_large: 413, insufficient_space: 507, busy: 409, provider_private_only: 409, backup_failed: 503 } as const;
    return json(status[error.code], { error: error.code });
  }
  if (error instanceof TeachTaskError) {
    const status = { not_found: 404, busy: 409, empty_recording: 409, teach_unavailable: 503, draft_failed: 502, skill_save_refused: 403,
      protected_input_refused: 403, protected_field_required: 409 } as const;
    return json(status[error.code], { error: error.code });
  }
  if (error instanceof SecretStoreError) return json(SECRET_ERROR_STATUS[error.code], { error: error.code });
  // The database's message names the user and thread; the wire only says not_found.
  if (error instanceof IsolationError) return json(404, { error: "not_found" });
  if (error instanceof RunInputError) return json(400, { error: error.message });
  if (error instanceof ThreadArchivedError) return json(409, { error: "thread_archived" });
  if (error instanceof ThreadBotMismatchError) return json(409, { error: "thread_bot_mismatch" });
  if (error instanceof ThreadBusyError || error instanceof RunIdTakenError) return json(409, { error: "thread_busy" });
  // An unknown id never tells whether it exists elsewhere; the others are this thread's state.
  if (error instanceof RunRefusedError) {
    if (error.reason === "not_found") return json(404, { error: "not_found" });
    return json(error.reason === "unknown_interrupt" ? 400 : 409, { error: error.reason });
  }
  return null;
}
