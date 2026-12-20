import { PROVIDER_PERMISSION_MAX_BYTES } from "@ownbot/adapter-kit";
import { SANDBOX_BODY_MAX_BYTES, BOT_MESSAGE_MAX_ARGUMENT_BYTES, SEND_BOT_MESSAGE_TOOL, SKILL_TOOL_ARGUMENT_MAX_BYTES, SKILL_WRITE_TOOLS, TOOL_ARGUMENTS_MAX_BYTES, TOOL_CALL } from "@ownbot/contracts";
import { ToolCallError } from "../tools/governed.ts";

export function createToolArguments() {
  // Governed tools wait for TOOL_CALL_END to commit so they run on durable arguments. Arguments
  // past the byte limit are neither stored nor sent, and such a call never runs.
  const privateArgs = new Map<string, string>();
  const toolArgs = new Map<string, string>();
  const toolArgBytes = new Map<string, number>();
  const oversizedArgs = new Set<string>();
  const durableArgs = new Map<string, string | ToolCallError>();
  const argsWaiters = new Map<string, Array<{ resolve: (text: string) => void; reject: (error: Error) => void }>>();
  let toolCallsReleased: Error | null = null;
  const storedArguments = (toolCallId: string): Promise<string> => {
    const known = durableArgs.get(toolCallId);
    if (known instanceof ToolCallError) return Promise.reject(known);
    if (known !== undefined) return Promise.resolve(known);
    if (toolCallsReleased) return Promise.reject(toolCallsReleased);
    return new Promise((resolve, reject) => {
      argsWaiters.set(toolCallId, [...(argsWaiters.get(toolCallId) ?? []), { resolve, reject }]);
    });
  };
  const argsStored = (toolCallId: string): void => {
    const text = privateArgs.get(toolCallId) ?? toolArgs.get(toolCallId) ?? "";
    const tooLarge = oversizedArgs.has(toolCallId) ? new ToolCallError("invalid_arguments", "arguments too large") : null;
    durableArgs.set(toolCallId, tooLarge ?? text);
    for (const waiter of argsWaiters.get(toolCallId) ?? []) {
      if (tooLarge) waiter.reject(tooLarge);
      else waiter.resolve(text);
    }
    argsWaiters.delete(toolCallId);
  };
  /** False for a delta past the call's arguments limit: dropped, and the call marked too large. */
  const argsFit = (toolCallId: string, delta: string, toolName?: string, localCli = false): boolean => {
    if (oversizedArgs.has(toolCallId)) return false;
    const bytes = (toolArgBytes.get(toolCallId) ?? 0) + Buffer.byteLength(delta, "utf8");
    const defaultMax = toolName && SKILL_WRITE_TOOLS.includes(toolName) ? SKILL_TOOL_ARGUMENT_MAX_BYTES
      : toolName === SEND_BOT_MESSAGE_TOOL || toolName === TOOL_CALL ? BOT_MESSAGE_MAX_ARGUMENT_BYTES : TOOL_ARGUMENTS_MAX_BYTES;
    const maxBytes = localCli && (toolName === "run_command" || toolName === "write_file") ? SANDBOX_BODY_MAX_BYTES
      : localCli ? Math.max(defaultMax, PROVIDER_PERMISSION_MAX_BYTES) : defaultMax;
    if (bytes > maxBytes) {
      oversizedArgs.add(toolCallId);
      return false;
    }
    toolArgBytes.set(toolCallId, bytes);
    return true;
  };
  /** The run stops writing: a call whose arguments are not durable yet never will be, so never runs. */
  const releaseToolCalls = (): void => {
    toolCallsReleased ??= new Error("the run stopped before the tool call's arguments were stored");
    for (const waiters of argsWaiters.values()) for (const waiter of waiters) waiter.reject(toolCallsReleased);
    argsWaiters.clear();
  };

  const forgetPrivateArgs = (toolCallId: string) => {
    if (privateArgs.delete(toolCallId)) durableArgs.delete(toolCallId);
  };
  return { privateArgs, forgetPrivateArgs, toolArgs, storedArguments, argsStored, argsFit, releaseToolCalls };
}
