import { EventType, type BaseEvent } from "@ag-ui/client";

/**
 * Why a tool call failed, for the calls of this session's runs. react-ag-ui marks every live
 * TOOL_CALL_RESULT as not an error and drops the server's `metadata.ownbot.error`, so the agent
 * records the code here as the event passes and the tool card reads it back. A reload does not
 * need this: the history adapter keeps the stored code on the part.
 */
const errors = new Map<string, string>();

const keyOf = (threadId: string, toolCallId: string): string => `${threadId}\u0000${toolCallId}`;

/** The error code of a TOOL_CALL_RESULT (metadata.ownbot.error), if it has one. */
function resultError(event: BaseEvent): string | undefined {
  const metadata = (event as { metadata?: unknown }).metadata;
  const ownbot = typeof metadata === "object" && metadata !== null ? (metadata as { ownbot?: unknown }).ownbot : undefined;
  const error = typeof ownbot === "object" && ownbot !== null ? (ownbot as { error?: unknown }).error : undefined;
  return typeof error === "string" ? error : undefined;
}

/** Records the error of a tool result event of the thread's run; any other event is ignored. */
export function noteToolResult(threadId: string, event: BaseEvent): void {
  if (event.type !== EventType.TOOL_CALL_RESULT) return;
  const toolCallId = (event as { toolCallId?: unknown }).toolCallId;
  const error = resultError(event);
  if (typeof toolCallId === "string" && error !== undefined) errors.set(keyOf(threadId, toolCallId), error);
}

/** The error code noted for a call of the thread (the server's thread id), if it failed live. */
export function liveToolError(threadId: string | undefined, toolCallId: string): string | undefined {
  return threadId === undefined ? undefined : errors.get(keyOf(threadId, toolCallId));
}
