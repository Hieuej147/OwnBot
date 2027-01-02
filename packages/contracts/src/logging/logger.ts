import { consoleColor, createConsoleSink } from "./console-sink.ts";
import { logContext, runWithLogContext } from "./context.ts";
import { redactEntry, redactText } from "./redact.ts";
import type { LogBindings, LogLevel, LogRecord, LogSink, ServerLogEvent, ServerLogEventName } from "./types.ts";

/**
 * The level of each event: error for what failed unexpectedly or lost a write,
 * warn for what was refused or dropped, info for outcomes, debug for what only explains a run.
 */
export const EVENT_LEVELS: { readonly [E in ServerLogEventName]: LogLevel } = {
  "queue.reconcile_failed": "error",
  "queue.message": "debug",
  "queue.failed": "error",
  "worker.ready": "info",
  "model_gateway.ready": "info",
  "model_gateway.start_failed": "error",
  "model_gateway.account_store_failed": "warn",
  "model_gateway.admission": "info",
  "model_gateway.inference": "info",
  "service.registration_failed": "error",
  "service.heartbeat_failed": "warn",
  "metrics.failed": "warn",
  "metrics.listening": "info",
  "server.start_failed": "error",
  "audit.retention_purged": "info",
  "audit.retention_failed": "error",
  "audit.retention_invalid": "error",
  "event.delta_compaction_failed": "error",
  "event.delta_retention_invalid": "error",
  "schedule.fired": "info",
  "schedule.skipped": "info",
  "schedule.run_now": "info",
  "schedule.deferred": "info",
  "schedule.failed": "error",
  "http.internal_error": "error",
  "http.request_refused": "warn",
  "voice.completed": "info",
  "db.pool.saturated": "warn",
  "health.db_unavailable": "error",
  "artifact.blob_missing": "warn",
  "artifact.upload_failed": "warn",
  "artifact.upload_cleanup_failed": "warn",
  "artifact.storage_unavailable": "warn",
  "run.internal_error": "error",
  "run.provider_timings": "info",
  "run.provider_failed": "error",
  "run.terminal_write_failed": "error",
  "run.play_failed": "error",
  "run.attach_failed": "error",
  "audit.write_failed": "error",
  "usage.write_failed": "error",
  "run.refused": "warn",
  "run.fenced": "warn",
  "worker.admission_changed": "info",
  "run.lease_check_failed": "warn",
  "run.illegal_transition": "warn",
  "run.frame_refused": "warn",
  "run.listener_dropped": "warn",
  "run.preview_subscription_failed": "warn",
  "remote.compaction_failed": "warn",
  "remote.run_failed": "warn",
  "policy.rule_invalid": "warn",
  "policy.reviewed": "info",
  "policy.review_failed": "warn",
  "tool.failed": "warn",
  "mcp.discovery_failed": "warn",
  "mcp.tool_dropped": "warn",
  "composio.request_failed": "error",
  "composio.tool_dropped": "warn",
  "connector.discovery_failed": "error",
  "sandbox.computer_started": "info",
  "sandbox.admission_wait": "info",
  "sandbox.admission_wait_finished": "info",
  "sandbox.computer_reaped": "info",
  "sandbox.stdio_failed": "warn",
  "sandbox.stdio_renewal_unsupported": "info",
  "sandbox.stop_failed": "error",
  "sandbox.resource_finish_failed": "warn",
  "sandbox.workspace_checkpoint_failed": "warn",
  "sandbox.claim_lost": "warn",
  "sandbox.inventory_unavailable": "warn",
  "sandbox.prewarm_failed": "warn",
  "sandbox.reap_failed": "error",
  "sandbox.remove_failed": "error",
  "connector.tool_dropped": "warn",
  "composio.account_cleanup_failed": "error",
  "thread.title_write_failed": "warn",
  "run.failed": "info",
  "run.cancelled": "info",
  "thread.title_failed": "info",
  "channel.routed": "info",
  "channel.route_failed": "warn",
  "channel.summarized": "info",
  "channel.summary_failed": "warn",
  "memory.review_failed": "warn",
  "thread.title_generated": "info",
  "auth.single_user": "warn",
  "auth.single_user_shared_address": "warn",
  "auth.signed_in": "info",
  "auth.sign_in_refused": "warn",
  "auth.access_revoked": "info",
  "auth.audit_failed": "error",
  "auth.mobile_sign_in_cleanup_failed": "warn",
  "auth.desktop_session_failed": "warn",
  "auth.library_debug": "debug",
  "auth.library_info": "info",
  "auth.library_warn": "warn",
  "auth.library_error": "error",
  "supervisor.ready": "info",
  "supervisor.start_failed": "error",
  "supervisor.request_failed": "warn",
  "supervisor.skills_volume_cleanup_failed": "warn",
  "supervisor.provider_config_volume_cleanup_failed": "warn",
  "supervisor.proxy_started": "info",
  "supervisor.member_web_visits_failed": "warn",
  "supervisor.computer_replaced": "info",
  "supervisor.computer_tunnel_refused": "warn",
  "supervisor.computer_not_ready": "warn",
  "supervisor.shell_isolation_unavailable": "warn",
  "supervisor.desktop_attached": "info",
  "supervisor.desktop_not_ready": "warn",
  "supervisor.computer_started": "info",
  "supervisor.browser_close_failed": "warn",
  "supervisor.computer_removed": "info",
  "supervisor.workspace_backup_failed": "warn",
  "provider.install": "info",
  "provider.update": "info",
  "provider.rollback": "info",
  "effects.marked_uncertain": "info",
  "runs.settled_orphans": "info",
  "server.listening": "info",
  "server.screen_listening": "info",
  "server.sandbox_terminal_audit_failed": "error",
  "server.user_computer_socket_failed": "error",
  "server.user_computer_revocation_invalid": "warn",
  "remote.frames_dropped": "debug",
  "provider_state.dropped": "warn",
  "remote.duplicate_tool_result": "debug",
};

export interface Logger {
  /** Writes the event, redacted, with this logger's bindings and the async context's. Never throws. */
  log(event: ServerLogEvent): void;
  /** A logger that adds `bindings` to every record. */
  child(bindings: LogBindings): Logger;
  /** Runs `fn` with `bindings` in the async context: every logger adds them while it plays. */
  withContext<T>(bindings: LogBindings, fn: () => T): T;
}

/** The name of what redaction threw, scrubbed; "unknown" when even that cannot be read. */
function failureName(error: unknown): string {
  try {
    return error instanceof Error ? redactText(error.name || "Error") : typeof error;
  } catch {
    return "unknown";
  }
}

/** The fallback record's context: the bindings and the async context (correlationId), or none when copying them throws. */
function fallbackContext(bindings: LogBindings): LogBindings {
  try {
    return { ...bindings, ...logContext() };
  } catch {
    return {};
  }
}

export function createLogger(options: { sink: LogSink; bindings?: LogBindings }): Logger {
  const bindings = options.bindings ?? {};
  return {
    log(event) {
      let record: LogRecord;
      try {
        record = {
          level: EVENT_LEVELS[event.event],
          entry: redactEntry(event) as LogRecord["entry"],
          context: { ...bindings, ...logContext() },
        };
      } catch (error) {
        // A value redaction cannot read (a throwing getter, a revoked Proxy) costs the event its fields, not the caller.
        record = { level: EVENT_LEVELS[event.event], entry: { event: event.event, logFailure: failureName(error) }, context: fallbackContext(bindings) };
      }
      try {
        options.sink.write(record);
      } catch {
        // Logging never fails what is being logged.
      }
    },
    child: (more) => createLogger({ sink: options.sink, bindings: { ...bindings, ...more } }),
    withContext: (more, fn) => runWithLogContext(more, fn),
  };
}

// Coloured by level on a terminal (LOG_COLOR=on|off overrides); plain JSON lines otherwise.
let installed: Logger = createLogger({ sink: createConsoleSink({ color: consoleColor() }) });

/** Logs `event` through the server's logger (default: one JSON line on the console). */
export function logEvent(event: ServerLogEvent): void {
  installed.log(event);
}

/** Replaces the server's logger; returns what puts the previous one back (tests). */
export function setLogger(logger: Logger): () => void {
  const previous = installed;
  installed = logger;
  return () => {
    installed = previous;
  };
}
