import {
  POLICY_EFFECTS,
  FORGET_SECRET_TOOL,
  RUN_AGENT_TOOL,
  SECRET_REQUEST_TOOL,
  PolicyRuleMatchSchema,
  policyEffectRank,
  type PolicyContext,
  type PolicyEffect,
  type PolicyRule,
  type PolicyRuleMatch,
} from "@ownbot/contracts";

export type RuleLayer = "team_rule" | "rule";

export interface MatchedRule {
  rule: PolicyRule;
  effect: PolicyEffect;
  layer: RuleLayer;
}

function isPolicyEffect(value: string): value is PolicyEffect {
  return (POLICY_EFFECTS as readonly string[]).includes(value);
}

/** The validated match, or null when it is not one (including a value that throws on read). */
function parseMatch(value: unknown): PolicyRuleMatch | null {
  try {
    const parsed = PolicyRuleMatchSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Policy fields available during rule matching, including native tool identity when supplied. */
export type RuleTarget = Pick<PolicyContext, "tool" | "intent" | "initiator" | "host" | "server" | "composioToolkit" | "apiKey" |
  "provider" | "providerTool" | "nativeProviderTool"> & Partial<Pick<PolicyContext, "botId">>;

function matchesAction(match: PolicyRuleMatch, context: RuleTarget): boolean {
  if (match.tools && !match.tools.includes(context.tool)) return false;
  if (match.intents && !match.intents.includes(context.intent)) return false;
  if (match.initiators && !match.initiators.includes(context.initiator)) return false;
  if (match.hosts && (context.host === undefined || !match.hosts.includes(context.host))) return false;
  if (match.servers && (context.server === undefined || !match.servers.includes(context.server))) return false;
  if (match.composioToolkits && (context.composioToolkit === undefined || !match.composioToolkits.includes(context.composioToolkit))) return false;
  if (match.apiKey && (match.apiKey.name !== context.apiKey?.name || match.apiKey.origin !== context.apiKey.origin)) return false;
  if (match.providerTool && (match.providerTool.provider !== context.provider || match.providerTool.providerTool !== context.providerTool)) return false;
  return true;
}

/**
 * How one stored rule applies to an action: its effect when it matches, null when it does not.
 * Fail-closed: an unknown effect counts as deny; a malformed match counts as matching every action
 * unless the rule is an allow, which then matches nothing, or a pre_approved, which then asks. A
 * broken rule never allows.
 */
function ruleEffect(rule: PolicyRule, context: RuleTarget, layer: RuleLayer): PolicyEffect | null {
  const effect = isPolicyEffect(rule.effect) ? rule.effect : null;
  const match = parseMatch(rule.match);
  if (effect === null || match === null) {
    const failClosed = effect ?? "deny";
    if (failClosed === "allow") return null;
    // pre_approved can still allow (through the reviewer): broken, it only asks.
    return failClosed === "pre_approved" ? "ask" : failClosed;
  }
  if (match.providerTool && rule.botId !== context.botId) return null;
  if (effect === "allow" || effect === "pre_approved") {
    if (context.tool === FORGET_SECRET_TOOL || (context.tool === SECRET_REQUEST_TOOL && !match.apiKey)) return null;
    if (layer === "rule" && context.tool === RUN_AGENT_TOOL && context.nativeProviderTool !== "internal" && !match.providerTool) return null;
  }
  return matchesAction(match, context) ? effect : null;
}

/** Rules whose effect or match is not valid, sorted by id. */
export function invalidRuleIds(rules: readonly PolicyRule[]): string[] {
  return rules.filter((rule) => !isPolicyEffect(rule.effect) || parseMatch(rule.match) === null).map((rule) => rule.id).sort();
}

function before(a: PolicyRule, b: PolicyRule): boolean {
  return a.id !== b.id ? a.id < b.id : a.label < b.label;
}

/**
 * The strictest matching rule across both layers (OpenBot approvals/policy.ts strictestRule). A tie
 * goes to the team rule, then to the smallest id, so the result never depends on rule order.
 */
export function strictestRule(context: RuleTarget, team: readonly PolicyRule[], personal: readonly PolicyRule[]): MatchedRule | null {
  let best: MatchedRule | null = null;
  for (const [layer, rules] of [["team_rule", team], ["rule", personal]] as const) {
    for (const rule of rules) {
      const effect = ruleEffect(rule, context, layer);
      if (!effect) continue;
      const rank = policyEffectRank(effect);
      if (
        !best ||
        rank > policyEffectRank(best.effect) ||
        (rank === policyEffectRank(best.effect) && layer === best.layer && before(rule, best.rule))
      ) {
        best = { rule, effect, layer };
      }
    }
  }
  return best;
}
