import { z } from "zod";
import { INITIATOR_KINDS, POLICY_DECISIONS, POLICY_DECISION_SOURCES } from "./policy.ts";

export const AUDIT_DECISIONS = [...POLICY_DECISIONS, "observed"] as const;
export type AuditDecision = (typeof AUDIT_DECISIONS)[number];

/**
 * audit_events.initiator_kind: the initiators of actions, and "system" for what the server does on
 * its own (sandbox.computer_stopped: the sandbox lifecycle). Not a policy initiator: no rule
 * matches it.
 */
export const AUDIT_INITIATOR_KINDS = [...INITIATOR_KINDS, "system"] as const;
export type AuditInitiatorKind = (typeof AUDIT_INITIATOR_KINDS)[number];

/**
 * Sources rows written before Boundaries and Approvals (GOV1) carry: the winning rule's effect
 * ("deny", "ask", "allow") and "no_policy" for a user without rules. Never written any more; kept so
 * the trail stays readable and its check constraint holds.
 */
export const LEGACY_DECISION_SOURCES = ["deny", "ask", "allow", "no_policy"] as const;

/**
 * audit_events.decision_source: the policy's sources, "unknown_tool" for a tool call that names no
 * tool of the registry (always deny, decided before any policy is read), and "approval": a
 * person's answer to an "ask" or "hand_off" (action.approved / action.rejected), and the "allow" of
 * an approved action the policy still asks about when it runs. "user_request": a person's own API
 * request, which no policy decides (secret.changed, mcp.connection_tested,
 * composio.connection_changed, audit.exported). "lifecycle": the sandbox lifecycle removing a
 * computer (sandbox.computer_stopped), which no policy decides either. "configuration": the
 * deployment's configuration deciding (person.admin_by_configuration: INITIAL_ADMIN_EMAILS).
 */
export const AUDIT_DECISION_SOURCES = [
  ...POLICY_DECISION_SOURCES,
  ...LEGACY_DECISION_SOURCES,
  "unknown_tool",
  "provider_arguments_too_large",
  "approval",
  "user_request",
  "lifecycle",
  "configuration",
  "provider_observation",
] as const;
export type AuditDecisionSource = (typeof AUDIT_DECISION_SOURCES)[number];

/**
 * The sign-in events belong to no bot: the row's user is whose action it was (the
 * person signing in, or the administrator), target.personId whom it was about. They never carry an
 * address or a token.
 */
export const AUTH_AUDIT_EVENT_TYPES = [
  "session.signed_in",
  "session.refused",
  "person.admin_by_configuration",
  "person.role_changed",
  "person.access_revoked",
  "person.access_restored",
  "person.owner_bootstrapped",
  "person.owner_identity_linked",
  "person.invitation_created",
  "person.invitation_revoked",
  "person.invitation_accepted",
  "person.bot_access_changed",
  "person.member_provider_changed",
  "person.owner_provider_granted",
  "person.owner_provider_revoked",
  "person.web_access_granted",
  "person.web_access_revoked",
  "person.mcp_access_changed",
  "session.revoked",
  "session.device_key_created",
  "session.mobile_sign_in_approved",
  "session.mobile_sign_in_cancelled",
] as const;
export type AuthAuditEventType = (typeof AUTH_AUDIT_EVENT_TYPES)[number];

/**
 * audit_events.event_type: "action.decided" is written, and committed, before an action may run;
 * "action.failed" follows when an action that was allowed to run threw. "action.approved" and
 * "action.rejected" record a person's answer to an "ask" or "hand_off" decision (they point at that
 * decision); running the approved action is decided again, in its own "action.decided" row.
 * "secret.changed" records a create, rotate or delete of a user's secret, in that change's
 * transaction; it belongs to no bot, and names the secret only. "mcp.connection_tested" records an
 * owner's Test connection, once it ended: which server, whether a request carrying its secret was
 * sent, and the outcome. "mcp.credential_changed" records personal connection and owner sharing
 * changes in their transaction, with only the server id as the target. "composio.connection_changed" records a toolkit
 * connected or revoked, in that change's transaction; it belongs to no bot and never names the
 * connected account. "routine.webhook_received" records a signed webhook delivery to a routine
 * (accepted, replay or rate_limit), in its transaction: the routine and the body size only, never
 * the payload, the signature or the secret. "sandbox.computer_stopped" records the sandbox lifecycle
 * removing a bot's computer, written before the provider is asked to stop it, only by the operation
 * that still holds the computer's claim: which generation, and why.
 * "audit.exported" records a person taking the trail out as CSV: whose rows and how many; it belongs
 * to no bot.
 */
export const USER_COMPUTER_LIFECYCLE_EVENTS = [
  "user_computer.paired", "user_computer.enabled", "user_computer.disabled",
  "user_computer.removed", "user_computer.revoked",
] as const;

export const AUDIT_EVENT_TYPES = [
  "action.decided",
  "action.failed",
  "action.approved",
  "action.hand_off_requested",
  "action.hand_off_settled",
  "action.rejected",
  "action.observed",
  "question.answered",
  "secret.changed",
  "mcp.credential_changed",
  "mcp.connection_tested",
  "composio.connection_changed",
  "routine.webhook_received",
  "routine.created",
  "routine.updated",
  "routine.paused",
  "bot.restriction_lifted",
  "sandbox.egress_changed",
  "sandbox.computer_started",
  "sandbox.computer_stopped",
  "sandbox.screen_mode_changed",
  "sandbox.terminal_opened",
  "sandbox.terminal_closed",
  "sandbox.file_downloaded",
  "audit.exported",
  ...USER_COMPUTER_LIFECYCLE_EVENTS,
  "user_computer.requested",
  "user_computer.grant_enabled",
  "user_computer.grant_disabled",
  "user_computer.command_preference_changed",
  "provider.owner_credential_used",
  ...AUTH_AUDIT_EVENT_TYPES,
] as const;
export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

/** Event types of rows that belong to no bot (audit_events_bot_check). */
export const BOTLESS_AUDIT_EVENT_TYPES = [
  "secret.changed",
  "mcp.credential_changed",
  "mcp.connection_tested",
  "composio.connection_changed",
  "audit.exported",
  ...USER_COMPUTER_LIFECYCLE_EVENTS,
  ...AUTH_AUDIT_EVENT_TYPES,
] as const satisfies readonly AuditEventType[];

/**
 * Why the sandbox lifecycle removes a computer: its operation left processes or a taken-over claim
 * marked it (dirty), it was aborted, it failed, it sat idle (or a dead worker left it), or its
 * owner changed the network policy.
 */
export const COMPUTER_STOP_REASONS = ["dirty", "aborted", "failed", "idle", "owner", "egress_changed"] as const;
export type ComputerStopReason = (typeof COMPUTER_STOP_REASONS)[number];

/** Longest value kept in an audit target, in code points; longer values are cut. */
export const AUDIT_TARGET_VALUE_MAX_LENGTH = 512;

/** Longest reason kept on an audit row (audit_events.reason), in code points; longer ones are cut. */
export const AUDIT_REASON_MAX_LENGTH = 1_000;

const auditTargetValue = z
  .string()
  .transform((value) => Array.from(value).slice(0, AUDIT_TARGET_VALUE_MAX_LENGTH).join(""));

/**
 * audit_events.target: what an action acts on, as the server describes it. A closed set of keys,
 * so nothing else (arguments, results, message text, secrets) can be written there; every value
 * is cut to AUDIT_TARGET_VALUE_MAX_LENGTH code points. Later steps add keys (path, command, ...)
 * with the actions that carry them.
 */
export const AuditTargetSchema = z
  .object({
    /** rename_thread: the thread renamed, always the run's own thread. */
    threadId: auditTargetValue.optional(),
    computerId: auditTargetValue.optional(),
    screenAction: auditTargetValue.optional(),
    screenCoordinates: auditTargetValue.optional(),
    screenDelta: auditTargetValue.optional(),
    screenKeys: auditTargetValue.optional(),
    characterCount: auditTargetValue.optional(),
    command: auditTargetValue.optional(),
    cwd: auditTargetValue.optional(),
    exitCode: auditTargetValue.optional(),
    durationMs: auditTargetValue.optional(),
    confirmed: auditTargetValue.optional(),
    runWithoutAsking: auditTargetValue.optional(),
    /** A surface click admitted as a person's chat turn. */
    surfaceId: auditTargetValue.optional(),
    surfaceRevision: auditTargetValue.optional(),
    surfaceAction: auditTargetValue.optional(),
    /**
     * remote_agent: the host (and port) of the endpoint dialled. fetch_url: the host of the page.
     * Never a path or a query.
     */
    host: auditTargetValue.optional(),
    /** An MCP tool: the slug of its server, and the id and revision of the server the call is about. */
    server: auditTargetValue.optional(),
    serverId: auditTargetValue.optional(),
    serverRevision: auditTargetValue.optional(),
    credentialRevision: auditTargetValue.optional(),
    ownerProviderMode: auditTargetValue.optional(),
    ownerId: auditTargetValue.optional(),
    termsVersion: auditTargetValue.optional(),
    dailyRunLimit: auditTargetValue.optional(),
    concurrentRunLimit: auditTargetValue.optional(),
    dailyTokenLimit: auditTargetValue.optional(),
    dailyCostLimitUsd: auditTargetValue.optional(),
    /**
     * A Composio tool, and composio.connection_changed: the toolkit, and the id and revision of the
     * connection the call is about, and the tool's own slug, which its name may only start with. Never
     * the connected account.
     */
    composioToolkit: auditTargetValue.optional(),
    composioTool: auditTargetValue.optional(),
    connectionId: auditTargetValue.optional(),
    connectionRevision: auditTargetValue.optional(),
    /** secret.changed: which secret; never its value. */
    secretId: auditTargetValue.optional(),
    secretName: auditTargetValue.optional(),
    secretOrigin: auditTargetValue.optional(),
    /**
     * mcp.connection_tested (with serverId): "true" once a request carrying the secret's header was
     * sent, else "false", and "ok" or a fixed failure code.
     */
    secretUsed: auditTargetValue.optional(),
    outcome: auditTargetValue.optional(),
    /** routine.webhook_received (with outcome): which routine, and the body size in bytes. */
    routineId: auditTargetValue.optional(),
    bodyBytes: auditTargetValue.optional(),
    fileBytes: auditTargetValue.optional(),
    fileMode: auditTargetValue.optional(),
    artifactId: auditTargetValue.optional(),
    sourcePath: auditTargetValue.optional(),
    paths: auditTargetValue.optional(),
    query: auditTargetValue.optional(),
    processId: auditTargetValue.optional(),
    matchCount: auditTargetValue.optional(),
    integrationId: auditTargetValue.optional(),
    bindingId: auditTargetValue.optional(),
    recipientBotId: auditTargetValue.optional(),
    /** close_wait: the open wait it closes. */
    waitId: auditTargetValue.optional(),
    /** send_to_channel and update_channel: the group the call is about. */
    channelId: auditTargetValue.optional(),
    deliveryId: auditTargetValue.optional(),
    skillId: auditTargetValue.optional(),
    skillDigest: auditTargetValue.optional(),
    revisionId: auditTargetValue.optional(),
    provider: auditTargetValue.optional(),
    providerTool: auditTargetValue.optional(),
    /** A sandbox file tool: the workspace-relative path, as validated; never file content. */
    path: auditTargetValue.optional(),
    /**
     * sandbox.egress_changed: the new revision, whether the network is enabled and the
     * owner's exact hosts, comma-separated (host names only, cut like every value).
     */
    egressRevision: auditTargetValue.optional(),
    egressEnabled: auditTargetValue.optional(),
    webAccess: auditTargetValue.optional(),
    egressHosts: auditTargetValue.optional(),
    /**
     * run_command: the bot's computer generation the decision expects (the
     * running one, or the next when none runs). Observed, not approved: never compared on resume.
     */
    computerGeneration: auditTargetValue.optional(),
    /** A managed shell job's runtime-local identifier. */
    jobId: auditTargetValue.optional(),
    /** sandbox.screen_mode_changed: the mode after the owner takes or releases control. */
    screenMode: auditTargetValue.optional(),
    terminalSessionId: auditTargetValue.optional(),
    /** sandbox.computer_stopped (with computerGeneration): a ComputerStopReason. */
    stopReason: auditTargetValue.optional(),
    /**
     * The sign-in events: the person the event is about (a user id), the role given
     * (person.role_changed), and why a sign-in was refused (session.refused: email_domain | revoked).
     */
    personId: auditTargetValue.optional(),
    invitationId: auditTargetValue.optional(),
    botId: auditTargetValue.optional(),
    sessionId: auditTargetValue.optional(),
    role: auditTargetValue.optional(),
    reason: auditTargetValue.optional(),
    /** audit.exported: the view exported, how many rows, and "true" when the export was cut. */
    view: auditTargetValue.optional(),
    rowCount: auditTargetValue.optional(),
    truncated: auditTargetValue.optional(),
  })
  .strict();

export type AuditTarget = z.input<typeof AuditTargetSchema>;

/** A reason as audit_events.reason keeps it: cut to AUDIT_REASON_MAX_LENGTH code points. */
export function auditReason(reason: string): string {
  return Array.from(reason).slice(0, AUDIT_REASON_MAX_LENGTH).join("");
}
