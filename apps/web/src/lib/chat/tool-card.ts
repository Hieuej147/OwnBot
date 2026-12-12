import { COMPOSIO_TOOL_PREFIX, FORGET_SECRET_TOOL, MCP_TOOL_PREFIX, RUN_AGENT_TOOL, SECRET_REQUEST_TOOL, storedCallTarget } from "@ownbot/contracts";

/**
 * What a tool card shows, from the tool-call part (assistant-ui) and the open interrupt behind its
 * approval. Live, a decision shows on the approval (react-ag-ui settles it: approved false, or
 * resolution cancelled); after a reload it comes from the stored result's error code, which the
 * history adapter keeps on the part's UI-only `artifact`.
 *
 *   approval cancelled / error "cancelled" → cancelled     approval rejected / error "rejected" → rejected
 *   approval expired, or its interrupt past expiresAt → expired
 *   result with another error → failed                    result → done
 *   approval waiting, or the run waits on another interrupt → waiting
 *   approved, or the run still going → running
 *   no result and the run is over → stopped (the approval expired, or the run ended before the tool)
 */
export type ToolCardState =
  | "running"
  | "waiting"
  | "done"
  | "failed"
  | "rejected"
  | "cancelled"
  | "expired"
  | "stopped";

export interface ToolCardInput {
  result?: unknown;
  isError?: boolean | undefined;
  artifact?: unknown;
  approval?: { approved?: boolean | undefined; resolution?: "cancelled" | "expired" | undefined } | undefined;
  /** The tool-call part's status: the message's while the call has no result. */
  status: { type: string };
  /** The error code of the call's result seen live (react-ag-ui does not mark it); a reload has `artifact`. */
  liveError?: string | undefined;
  /** expiresAt (ISO 8601) of the open interrupt the approval answers, when it has one. */
  expiresAt?: string | undefined;
  now: number;
}

/** The error code the history adapter kept for a stored tool result, if any. */
export function storedToolError(artifact: unknown): string | undefined {
  if (typeof artifact !== "object" || artifact === null) return undefined;
  const error = (artifact as { error?: unknown }).error;
  return typeof error === "string" ? error : undefined;
}

/**
 * An MCP tool's name in its parts, or undefined for any other tool. A slug holds no "__" (contracts
 * McpServerSlugSchema), so the first one after the prefix ends it; the tool may hold more.
 */
export function mcpToolLabel(name: string): { server: string; tool: string } | undefined {
  if (!name.startsWith(MCP_TOOL_PREFIX)) return undefined;
  const rest = name.slice(MCP_TOOL_PREFIX.length);
  const end = rest.indexOf("__");
  if (end <= 0 || end + 2 >= rest.length) return undefined;
  return { server: rest.slice(0, end), tool: rest.slice(end + 2) };
}

/**
 * A Composio tool's name in its parts, or undefined for any other tool. The tool is its own slug when
 * the approval or the result tells it; the name alone may hold a shortened one.
 */
export function composioToolLabel(name: string, known: { approvalMetadata?: unknown; result?: unknown } = {}): { toolkit: string; tool: string } | undefined {
  if (!name.startsWith(COMPOSIO_TOOL_PREFIX)) return undefined;
  const rest = name.slice(COMPOSIO_TOOL_PREFIX.length);
  const end = rest.indexOf("__");
  if (end <= 0 || end + 2 >= rest.length) return undefined;
  const approved = (known.approvalMetadata as { ownbot?: { originalToolName?: unknown } } | undefined)?.ownbot?.originalToolName;
  const stated = (known.result as { tool?: unknown } | null | undefined)?.tool;
  const tool = [approved, stated].find((value): value is string => typeof value === "string" && value.length > 0);
  return { toolkit: rest.slice(0, end), tool: tool ?? rest.slice(end + 2) };
}

export function toolCardState(input: ToolCardInput): ToolCardState {
  const { approval } = input;
  const error = storedToolError(input.artifact) ?? input.liveError;
  if (approval?.resolution === "cancelled" || error === "cancelled") return "cancelled";
  if (approval?.resolution === "expired") return "expired";
  if (approval?.approved === false || error === "rejected") return "rejected";
  if (input.result !== undefined) return (input.isError || error !== undefined) && error !== "truncated" ? "failed" : "done";
  if (approval && approval.approved === undefined) {
    const expiry = input.expiresAt === undefined ? Number.NaN : Date.parse(input.expiresAt);
    return expiry <= input.now ? "expired" : "waiting";
  }
  if (approval?.approved === true || input.status.type === "running") return "running";
  // The run waits on an interrupt this card cannot answer.
  if (input.status.type === "requires-action") return "waiting";
  return "stopped";
}

export const TOOL_CARD_STATE_LABELS: Record<ToolCardState, string> = {
  running: "Running",
  waiting: "Waiting for your approval",
  done: "Done",
  failed: "Failed",
  rejected: "Rejected",
  cancelled: "Cancelled",
  expired: "Expired",
  stopped: "Did not run",
};

/** A tool result as plain text for display: a string as is, anything else as indented JSON. */
export function toolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  return JSON.stringify(result, null, 2) ?? String(result);
}

export function hostOf(value: string | undefined): string | undefined {
  try {
    if (!value) return undefined;
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password
      ? url.hostname.replace(/\.$/, "") : undefined;
  } catch { return undefined; }
}

export function alwaysAllowRule(call: { name: string; arguments: string }, options: { handOff?: boolean; remoteApproval?: boolean }) {
  const { name: tool, arguments: args } = storedCallTarget(call);
  if (options.handOff || options.remoteApproval || tool === RUN_AGENT_TOOL || tool === FORGET_SECRET_TOOL) return;
  let host: string | undefined;
  if (tool === "fetch_url") {
    try {
      const url = JSON.parse(args)?.url;
      host = typeof url === "string" ? hostOf(url) : undefined;
    } catch { return; }
    if (!host) return;
  }
  return { tool, host, withInterrupt: tool === SECRET_REQUEST_TOOL || tool === "fetch_url" || tool === "web_search" || tool.startsWith(MCP_TOOL_PREFIX) };
}

/** Everything the bot will send with the key, so the person approves the content too. */
export function secretRequestSummary(args: string) {
  try {
    const { name, method, url, headers, body } = JSON.parse(args);
    if (typeof name !== "string" || typeof method !== "string" || typeof url !== "string") return;
    const sent = body?.type === "text" ? body.value : body?.value === undefined ? undefined : JSON.stringify(body.value, null, 2);
    return [name, `${method} ${url}`,
      ...Object.entries(headers ?? {}).map(([header, value]) => `${header}: ${String(value)}`),
      ...(sent === undefined ? [] : ["", sent])].join("\n");
  } catch { return; }
}

/** How "Always allow" ended: the rule could not be saved (nothing was answered), or it was saved but the answer was not sent. */
type AlwaysAllowOutcome = "done" | "not_saved" | "not_sent";

/**
 * "Always allow" on a call waiting for approval: save the bot's allow rule first, then approve this
 * call. The call is approved only once the rule is saved, so a failed save leaves it waiting.
 */
export async function alwaysAllow(steps: {
  saveRule: () => Promise<void>;
  approve: () => Promise<void>;
}): Promise<AlwaysAllowOutcome> {
  try {
    await steps.saveRule();
  } catch {
    return "not_saved";
  }
  try {
    await steps.approve();
  } catch {
    return "not_sent";
  }
  return "done";
}
