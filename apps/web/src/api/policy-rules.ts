import { AllowRuleResponseSchema, AllowRulesResponseSchema, type AllowRulesResponse, type ProviderToolQualifier } from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

/**
 * "Always allow": stores an allow rule for `tool` on this bot (POST /api/bots/:botId/policy-rules).
 * A rule that already exists is not stored twice. A deny rule still wins over it.
 */
export async function allowToolForBot(botId: string, tool: string, interruptId?: string, providerTool?: ProviderToolQualifier): Promise<void> {
  AllowRuleResponseSchema.parse(await apiJson<unknown>(`/api/bots/${encodeURIComponent(botId)}/policy-rules`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool, interruptId, providerTool }),
  }));
}

export async function listPolicyRules(botId: string): Promise<AllowRulesResponse> {
  return AllowRulesResponseSchema.parse(await apiJson<unknown>(`/api/bots/${encodeURIComponent(botId)}/policy-rules`));
}
export async function revokePolicyRule(botId: string, ruleId: string): Promise<void> {
  await apiNoContent(`/api/bots/${encodeURIComponent(botId)}/policy-rules/${encodeURIComponent(ruleId)}`, { method: "DELETE" });
}
