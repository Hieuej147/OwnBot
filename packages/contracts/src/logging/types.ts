import type { RunStatus } from "../run-status.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

type MemoryAdmissionDecision = "ready" | "memory_pressure" | "heap_pressure" | "heap_and_memory_pressure";
type SandboxWait = { botId: string; runId?: string | undefined; lane: "interactive" | "background" | "operation"; reason: "computer" | "provider_writer" };

export type SupervisorLogEvent =
  | { event: "supervisor.ready"; port: number; deployment: string }
  | { event: "supervisor.start_failed"; error: unknown }
  | { event: "supervisor.member_web_visits_failed" }
  | { event: "supervisor.request_failed"; action: string; botId: string; code: string; errorName: string }
  | { event: "supervisor.skills_volume_cleanup_failed" | "supervisor.provider_config_volume_cleanup_failed"; botId: string }
  | { event: "supervisor.proxy_started"; botId: string; generation: number; egressRevision: number; hosts: number }
  | { event: "supervisor.computer_replaced"; botId: string; from: number; to: number }
  | { event: "supervisor.computer_tunnel_refused"; status: 403 | 407 | 502; reason: "unauthorized" | "invalid_target" | "not_a_computer" | "computer_unreachable" | "engine_unavailable" }
  | { event: "supervisor.desktop_attached" | "supervisor.desktop_not_ready"; botId: string; generation: number; desktopMs: number }
  | { event: "supervisor.computer_started"; botId: string; generation: number; fresh: boolean; proxyMs: number; volumesMs: number; containerMs: number; readyMs: number; totalMs: number }
  | { event: "supervisor.computer_not_ready" | "supervisor.shell_isolation_unavailable" | "supervisor.browser_close_failed" | "supervisor.computer_removed" | "supervisor.workspace_backup_failed"; botId: string; generation: number }
  | { event: `provider.${"install" | "update" | "rollback"}`; provider: string; outcome: "requested" | "completed" | "failed"; version?: string | null; stage?: string | undefined };

/** The run an event is about. */
interface RunRef {
  threadId: string;
  runId: string;
}

/** An action outside any thread has neither (ActionScope). */
interface ActionRef {
  threadId: string | null;
  runId: string | null;
}

/**
 * Every line the server logs, by event name. Metadata only: ids, counts,
 * enum-ish reasons, error names. The exceptions are an unexpected error (`error`, serialized and
 * redacted) and run.internal_error's / run.provider_failed's `message`/`stack` (filtered at the callsite, then redacted).
 */
export type ServerLogEvent =
  | { event: "run.provider_timings"; runId: string; botId?: string; provider: string; ensureMs?: number; spawnMs?: number; warm?: boolean; firstOutputMs?: number }
  | SupervisorLogEvent
  | { event: "queue.reconcile_failed" }
  | { event: "queue.message" | "queue.failed"; level: string }
  | { event: "worker.ready" }
  | { event: "worker.admission_changed"; decision: MemoryAdmissionDecision | "interactive_limit" | "draining"; shadow: MemoryAdmissionDecision;
      active: number; limit: number; reserveBytes: number; memoryAvailableBytes: number; heapAvailableBytes: number; waitedMs?: number | undefined }
  | ({ event: "sandbox.admission_wait" } & SandboxWait)
  | ({ event: "sandbox.admission_wait_finished"; outcome: "admitted" | "deferred" | "aborted" | "failed"; waitedMs: number } & SandboxWait)
  | { event: "model_gateway.ready" | "model_gateway.start_failed" }
  | { event: "model_gateway.account_store_failed"; code: "invalid_store_key" | "cleanup_failed" }
  | { event: "model_gateway.account_store_failed"; code: "blob_cleanup_failed"; userId: string; provider: string }
  | { event: "model_gateway.admission"; provider: string; mode: string; runId: string; botId: string; outcome: "allowed" | "refused" }
  | { event: "model_gateway.inference"; provider: string; mode: string; runId: string; botId: string; probe: boolean;
      outcome: "completed" | "refused" | "upstream_error" | "cancelled"; status: number; durationMs: number;
      refusal?: "run_access_lost" | "credential_unavailable" | "route_unavailable" }
  | { event: "service.registration_failed"; role: "api" | "worker" | "supervisor"; reason: string }
  | { event: "service.heartbeat_failed"; role: "api" | "worker" | "supervisor" }
  | { event: "metrics.listening"; role: "api" | "worker"; port: number }
  | { event: "metrics.failed"; role: "api" | "worker" | "supervisor"; reason: "listen" | "collect" }
  | { event: "audit.retention_purged"; count: number; cutoff: string }
  | { event: "audit.retention_failed" | "audit.retention_invalid" }
  | { event: "event.delta_compaction_failed" | "event.delta_retention_invalid" }
  | { event: "auth.mobile_sign_in_cleanup_failed" }
  | { event: "auth.desktop_session_failed"; error: unknown }
  | { event: "schedule.fired"; scheduleId: string; runId: string }
  | { event: "schedule.skipped"; scheduleId: string; reason: string; count?: number }
  | { event: "schedule.run_now"; scheduleId: string; runId?: string; channelId?: string }
  | { event: "schedule.deferred"; scheduleId: string; reason: string }
  | { event: "schedule.failed"; scheduleId?: string; errorName: string }
  | { event: "http.internal_error"; error: unknown }
  | { event: "http.request_refused"; method: string; route: string; status: number; code: string; reason?: string; fields?: string[] }
  | { event: "voice.completed"; status: number; bytes: number; durationMs: number }
  | { event: "db.pool.saturated"; max: number; active: number; waiting: number }
  | { event: "health.db_unavailable"; error: unknown }
  | { event: "artifact.blob_missing" | "artifact.storage_unavailable" | "artifact.upload_failed" | "artifact.upload_cleanup_failed" }
  | ({ event: "run.failed" | "run.cancelled"; phase: string; errorName: string; durationMs: number } & RunRef)
  | ({ event: "run.illegal_transition"; from: RunStatus | null; to: RunStatus } & RunRef)
  | ({ event: "run.internal_error"; errorName: string; message: string; stack?: string } & RunRef)
  | ({ event: "run.provider_failed"; provider: string; errorName: string; message: string; stack?: string } & RunRef)
  | ({ event: "run.refused"; reason: string } & RunRef)
  | ({ event: "run.fenced"; current: RunStatus | null } & RunRef)
  | ({ event: "run.lease_check_failed"; operation: "read" | "renew" } & RunRef)
  | ({ event: "run.terminal_write_failed" | "run.play_failed" | "run.attach_failed" | "thread.title_write_failed"; errorName: string } & RunRef)
  | ({ event: "run.frame_refused"; reason: string; type: string } & RunRef)
  | ({ event: "run.listener_dropped" } & RunRef)
  | { event: "run.preview_subscription_failed" }
  | ({ event: "remote.duplicate_tool_result"; toolCallIdHash: string; source: "stream" | "snapshot"; sameContent: boolean } & RunRef)
  | ({ event: "remote.compaction_failed"; errorName: string } & RunRef)
  | ({ event: "remote.run_failed"; failure: string; status?: number; remoteCode?: string } & RunRef)
  | ({ event: "remote.frames_dropped"; dropped: Record<string, number> } & RunRef)
  | ({ event: "provider_state.dropped"; reason: "too_large" | "unknown_target" | "invalid"; bytes: number } & RunRef)
  | ({ event: "policy.rule_invalid"; ruleIds: string[] } & ActionRef)
  | ({ event: "policy.reviewed"; verdict: string; failedClosed: boolean } & ActionRef)
  | ({ event: "policy.review_failed"; errorName: string } & ActionRef)
  | ({ event: "audit.write_failed"; auditId: string; errorName: string } & ActionRef)
  | ({ event: "tool.failed"; tool: string; toolCallId: string; errorName: string } & ActionRef)
  | ({ event: "usage.write_failed"; reason: "error" | "timeout"; errorName?: string } & RunRef)
  | ({ event: "thread.title_failed"; reason: "empty" | "error"; errorName?: string; durationMs: number } & RunRef)
  | { event: "channel.routed"; channelId: string; outcome: "members" | "idle" | "failed"; answerLength: number }
  | { event: "channel.route_failed"; channelId: string; errorName: string }
  | { event: "channel.summarized"; channelId: string; outcome: "saved" | "stale"; folded: number; answerLength: number }
  | { event: "channel.summary_failed"; channelId: string; errorName: string }
  | { event: "memory.review_failed"; threadId: string; reason: "invalid_answer" | "provider" | "skill_install" }
  | ({ event: "thread.title_generated"; written: boolean; durationMs: number } & RunRef)
  | { event: "mcp.discovery_failed"; serverId: string; failure: string }
  | { event: "mcp.tool_dropped"; serverId: string; tool: string | null; reason: string }
  | {
      event: "composio.request_failed";
      operation: "begin" | "check" | "complete" | "list" | "tools" | "execute" | "revoke" | "catalog";
      toolkit: string | null;
      connectionId?: string;
      failure: string;
      errorName: string;
      status?: number;
      code?: string;
      slug?: string;
      /** Composio's own short text, scrubbed by the adapter; the logger redacts "message" again. */
      message?: string;
    }
  | { event: "composio.tool_dropped"; connectionId: string; tool: string | null; reason: string }
  | { event: "connector.discovery_failed"; provider: string; errorName: string }
  | { event: "sandbox.computer_started" | "sandbox.computer_reaped"; botId: string; generation: number }
  | ({ event: "sandbox.stdio_failed"; provider: string; botId: string; generation: number; reason: string; exitCode?: number; signal?: number } & RunRef)
  | { event: "sandbox.stdio_renewal_unsupported"; botId: string; runId: string; generation: number }
  | { event: "sandbox.stop_failed"; botId: string; generation: number; errorName: string }
  | { event: "sandbox.resource_finish_failed"; botId: string; generation: number; errorName: string }
  | { event: "sandbox.workspace_checkpoint_failed"; botId: string; generation: number }
  | { event: "sandbox.claim_lost"; botId: string; generation: number }
  | { event: "sandbox.inventory_unavailable" }
  | { event: "sandbox.prewarm_failed"; botId: string; errorName: string }
  | { event: "sandbox.reap_failed"; errorName: string }
  | { event: "sandbox.remove_failed"; botId: string; errorName: string }
  | { event: "connector.tool_dropped"; provider: string; tool: string; reason: "duplicate_name" }
  | { event: "composio.account_cleanup_failed"; toolkit: string }
  | { event: "auth.single_user" }
  | { event: "auth.single_user_shared_address"; origins: string[] }
  | { event: "auth.signed_in"; userId: string }
  | { event: "auth.sign_in_refused"; reason: "email_domain" | "revoked" | "email_unverified" }
  | { event: "auth.access_revoked"; userId: string; revokedBy: string }
  | { event: "auth.audit_failed"; type: string; errorName: string }
  | { event: `auth.library_${LogLevel}`; message: string }
  | { event: "effects.marked_uncertain" | "runs.settled_orphans"; count: number }
  | { event: "server.sandbox_terminal_audit_failed" | "server.user_computer_socket_failed" | "server.user_computer_revocation_invalid" }
  | { event: "server.start_failed"; error: unknown }
  | { event: "server.listening" | "server.screen_listening"; port: number };

export type ServerLogEventName = ServerLogEvent["event"];

/** Context a logger adds to each record: its own bindings, then the async context's (correlationId). */
export type LogBindings = Readonly<Record<string, string>>;

/** One logged event as every sink receives it: already redacted. */
export interface LogRecord {
  level: LogLevel;
  /** The event and its fields, redacted; only the event and `logFailure` (an error name) when redaction threw (context kept). */
  entry: Readonly<Record<string, unknown>> & { event: ServerLogEventName };
  context: LogBindings;
}

export interface LogSink {
  write(record: LogRecord): void;
}
