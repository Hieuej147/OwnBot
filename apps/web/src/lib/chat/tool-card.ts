export { alwaysAllowRule, hostOf } from "@ownbot/client-core";

export { composioToolLabel, storedToolError, toolCardState, toolResultText } from "@ownbot/client-core";
export type { ToolCardInput } from "@ownbot/client-core";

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
