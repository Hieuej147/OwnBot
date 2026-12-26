import {
  effectiveSandboxCommands, FETCH_URL_TOOL, PolicyRuleMatchSchema, RUN_AGENT_TOOL, SANDBOX_COMMAND_TOOLS,
  SANDBOX_TOOLS, WEB_SEARCH_TOOL,
  type InitiatorKind, type Policy, type ProviderId, type ProviderNativeToolMode, type ToolPolicyMode,
} from "@ownbot/contracts";

const nativeCategories = new Set<string>([RUN_AGENT_TOOL, ...SANDBOX_TOOLS, ...SANDBOX_COMMAND_TOOLS, FETCH_URL_TOOL, WEB_SEARCH_TOOL]);

export function nativeToolModeForRun(
  configured: ProviderNativeToolMode,
  policy: Policy,
  scope: { provider: ProviderId; initiator: InitiatorKind; mode: ToolPolicyMode },
): ProviderNativeToolMode {
  if (configured === "ownbot_only") return "ownbot_only";
  // Claude's PreToolUse hook sends every native call through govern(), so per-call rules still apply.
  if (scope.provider === "claude") return "native_on";
  if (scope.mode === "rules") return "ownbot_only";
  // CEL may inspect runtime arguments, so an active boundary cannot be ruled out before a call.
  if (policy.boundaries.mode === "enforce" && policy.boundaries.rules.length) return "ownbot_only";
  const { preferences, team } = policy;
  if (preferences.askBeforeChanges || preferences.autoReview || team.requireAutoReview ||
      effectiveSandboxCommands(preferences.sandboxCommands, team.sandboxCommandsCap) !== "allow") {
    return "ownbot_only";
  }
  const rules = team.memberRules ? [...policy.teamRules, ...policy.personalRules] : policy.teamRules;
  return rules.some(({ effect, match }) => {
    if (effect === "allow") return false;
    const parsed = PolicyRuleMatchSchema.safeParse(match);
    if (!parsed.success) return true;
    const { tools, initiators, providerTool } = parsed.data;
    return (!initiators || initiators.includes(scope.initiator)) &&
      (!providerTool || providerTool.provider === scope.provider) &&
      (!tools || tools.some((tool) => nativeCategories.has(tool)));
  }) ? "ownbot_only" : "native_on";
}
