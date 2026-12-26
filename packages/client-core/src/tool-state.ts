import { COMPOSIO_TOOL_PREFIX, PROVIDER_ACTIVITY_TOOL, STEP_LABEL_TOOLS, stepLabel, storedCallTarget } from "@ownbot/contracts";
import { readToolName } from "./tool-name.ts";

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
  isPreliminary?: boolean | undefined;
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
  if (input.result !== undefined && !input.isPreliminary) return (input.isError || error !== undefined) && error !== "truncated" ? "failed" : "done";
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

/** OwnBot labels take precedence over generic connector names. */
export function traceToolName(part: { toolName: string; argsText: string; args: Record<string, unknown>; result?: unknown }, approvalMetadata?: unknown): string {
  const target = storedCallTarget({ name: part.toolName, arguments: part.argsText });
  const composio = composioToolLabel(target.name, { approvalMetadata, result: part.result });
  if (composio) return `${composio.toolkit} · ${composio.tool}`;
  if (STEP_LABEL_TOOLS.has(target.name)) {
    const label = stepLabel(target.name, target.name === part.toolName ? part.args : part.args.arguments);
    if (label === "Working…" && target.name === PROVIDER_ACTIVITY_TOOL && typeof part.args.tool === "string") {
      return readToolName(part.args.tool).label;
    }
    return label;
  }
  const { label, detail } = readToolName(target.name);
  return detail ? `${label} · ${detail}` : label;
}
