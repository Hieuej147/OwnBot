import { MCP_TOOL_PREFIX } from "@ownbot/contracts";
export { alwaysAllowRule, hostOf } from "@ownbot/client-core";

export { composioToolLabel, storedToolError, toolCardState, TOOL_CARD_STATE_LABELS, toolResultText } from "@ownbot/client-core";
export type { ToolCardInput, ToolCardState } from "@ownbot/client-core";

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
