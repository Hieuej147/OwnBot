import type { InitiatorKind, Policy, ToolPolicyMode } from "@ownbot/contracts";
import { offeredToModel } from "@ownbot/core";
import type { ToolRegistry } from "./types.ts";

/**
 * The tools the model is offered: every one that could run for some arguments (core
 * offeredToModel). Every invocation is governed again on the current policy.
 */
export function visibleToolNames(policy: Policy, initiator: InitiatorKind, registry: ToolRegistry, mode: ToolPolicyMode = "rules"): ReadonlySet<string> {
  return new Set(registry.filter((entry) => offeredToModel(policy, {
    tool: entry.name,
    intent: entry.intent,
    initiator,
    ...entry.connector?.policyScope,
  }, mode)).map((entry) => entry.name));
}
