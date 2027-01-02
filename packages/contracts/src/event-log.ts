import { z } from "zod";
import { SANDBOX_EGRESS_FIREWALL_MESSAGE } from "./sandbox.ts";

/**
 * The thread event log stores the AG-UI frames the server emits (events.type = frame type,
 * events.payload = the frame), plus OwnBot events under this prefix that are stored only and
 * never sent to a client. Rows written before the log switched to AG-UI keep the internal
 * lower.dot types of ./events.ts; readers handle both.
 */
export const OWNBOT_EVENT_PREFIX = "ownbot.";

/**
 * Logged when a message is inserted: its place in the thread's message tree. AG-UI 0.0.59 messages
 * carry no parent, so the tree is only in this event and in messages.parent_id.
 */
export const MESSAGE_LINKED_EVENT = "ownbot.message.linked";

export interface MessageLinkedPayload {
  type: typeof MESSAGE_LINKED_EVENT;
  messageId: string;
  parentId: string | null;
}

/**
 * RUN_ERROR.code written by OwnBot: why the run ended without RUN_FINISHED. "remote": the bot's
 * remote agent failed or sent what OwnBot refuses; "refused": the policy (or the operator's
 * origins) did not allow dialling it.
 */
export type RunErrorCode = "cancelled" | "provider" | "internal" | "interrupted" | "timeout" | "remote" | "refused" | "sandbox_busy";

export const SANDBOX_BUSY_RUN_ERROR_MESSAGE = "This bot is busy with other work. Try again in a moment.";

/**
 * The RUN_ERROR.message every client and the event log get for code "internal". The cause stays
 * in the server log (run.internal_error): it may carry SQL, parameters or user content.
 */
export const INTERNAL_RUN_ERROR_MESSAGE = "The run failed because of an internal error.";

/**
 * The RUN_ERROR.message for code "interrupted": the run was still running when the host stopped working on it:
 * a shutdown or restart (stopped by the shutdown, or failed by the startup sweep), or a worker that stopped
 * renewing its run lease while the server kept running (failed by lease recovery). Fixed, no details.
 */
export const INTERRUPTED_RUN_ERROR_MESSAGE = "The run was interrupted because the host restarted or stopped responding.";

/** The RUN_ERROR.message for code "timeout": the run reached RUN_MAX_DURATION_MS and was stopped. Fixed. */
export const TIMEOUT_RUN_ERROR_MESSAGE = "The run was stopped because it took longer than the time limit.";

export const IDLE_TIMEOUT_RUN_ERROR_MESSAGE = "The run was stopped because there was no activity within the idle time limit.";

/**
 * The RUN_ERROR.message for code "remote". Fixed: what the remote agent said (its own RUN_ERROR,
 * an HTTP error body) never reaches a client; the reason stays in the server log.
 */
export const REMOTE_RUN_ERROR_MESSAGE = "The bot's external agent failed or sent a response OwnBot does not accept.";

export const REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE = "The bot's external agent could not be reached.";
export const REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE = "The connection to the bot's external agent was interrupted.";

export const REMOTE_MODEL_ERROR_MESSAGES = {
  model_rate_limited: "The external agent's model reached its request limit.",
  model_access: "The external agent could not access its model.",
  model_rejected: "The external agent's model rejected the request.",
  model_unavailable: "The external agent's model is temporarily unavailable.",
} as const;

export type RemoteModelErrorCode = keyof typeof REMOTE_MODEL_ERROR_MESSAGES;

export function remoteModelErrorCode(code: unknown): RemoteModelErrorCode | undefined {
  return typeof code === "string" && Object.hasOwn(REMOTE_MODEL_ERROR_MESSAGES, code)
    ? code as RemoteModelErrorCode : undefined;
}

export function remoteRunErrorMessage(message: unknown): string {
  if (message === REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE || message === REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE) return message;
  return Object.values(REMOTE_MODEL_ERROR_MESSAGES).find((known) => known === message) ?? REMOTE_RUN_ERROR_MESSAGE;
}

/** The RUN_ERROR.message for code "refused": dialling the bot's external agent is not allowed. Fixed. */
export const REFUSED_RUN_ERROR_MESSAGE = "The bot's external agent may not be called: a policy or the server's settings refuse it.";

/** RUN_ERROR.message of a CLI run, by what the provider reported (its own text never leaves the server). Fixed. */
export const PROVIDER_RUN_ERROR_MESSAGES = {
  limit: "The provider account reached its usage limit.",
  dailyTokenLimit: "The provider account reached its daily token limit.",
  dailyCostLimitUsd: "The provider account reached its daily cost limit.",
  signIn: "The provider needs to be signed in again.",
  model: "The provider does not offer the selected model.",
  rateLimit: "The provider is rate limiting requests.",
  unavailable: "The model provider is temporarily unavailable.",
  mcpLoad: "The provider could not load an MCP server. Check its configuration and try again.",
  other: "The CLI provider could not complete this run.",
  notInstalled: "The provider CLI is not installed.",
  pinNotInstalled: "The host needs to install the pinned provider CLI version for this gateway computer.",
  computerDisconnected: "The connection to the bot's computer was lost. Try again.",
  inaccessible: "This run cannot access the CLI provider.",
  unsupported: "This provider is not available yet.",
  missing: "Choose a provider in this bot's settings before running it.",
  botUnavailable: "This bot is no longer available to you.",
  botProviderUnavailable: "This provider is unavailable for this bot.",
  nativeToolsRequired: "This provider runs only with its own tools, which the host's settings do not allow for this run.",
  egressFirewallRequired: SANDBOX_EGRESS_FIREWALL_MESSAGE,
  skillsSnapshotInvalid: "The read-only skill snapshot could not be verified or mounted.",
  providerConfigInvalid: "The read-only provider configuration could not be verified or mounted.",
  providerPrivateOnly: "This provider or sign-in method requires Private Computer mode.",
  sandboxUnavailable: "the sandbox is unavailable",
  pinnedSkillsInvalid: "The bot's pinned skill snapshot could not be verified.",
} as const;

export function providerRunErrorMessage(message: unknown): string {
  return Object.values(PROVIDER_RUN_ERROR_MESSAGES).find((known) => known === message) ?? PROVIDER_RUN_ERROR_MESSAGES.other;
}

export const PROVIDER_RETRY_EVENT = "ownbot.provider_retry";

export const ProviderRetrySchema = z.object({
  attempt: z.number().int().positive().optional(),
  maxAttempts: z.number().int().positive().optional(),
});

export type ProviderRetry = z.infer<typeof ProviderRetrySchema>;

export function isProviderMcpLoadFailure(text: string): boolean {
  return /^\s*(?:⚠\uFE0F?\s*|Agent execution error:\s*)?(?:The MCP server '[\w-]+' failed to initialize\b|MCP load failed for [\w-]+\b)/i.test(text);
}
