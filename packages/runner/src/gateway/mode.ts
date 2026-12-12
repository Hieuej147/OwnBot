import type { ToolPolicyMode } from "@ownbot/contracts";

/** Temporary product default until the admin rule editor is available. */
export function toolPolicyMode(env: Record<string, string | undefined> = process.env): ToolPolicyMode {
  const value = env.TOOL_POLICY_MODE ?? "always_allow";
  if (value !== "always_allow" && value !== "rules") throw new Error("TOOL_POLICY_MODE must be always_allow or rules");
  return value;
}
