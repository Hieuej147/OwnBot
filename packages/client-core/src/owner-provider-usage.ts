import { CLAUDE_SUBSCRIPTION_COST_NOTE, providerReportsCost, type OwnerProviderUsage, type ProviderId, type SharedProviderQuota, type SharedProviderUsage } from "@ownbot/contracts";

export function providerUsageQuotaInput(provider: ProviderId, tokens: string, cost: string): Pick<SharedProviderQuota, "dailyTokenLimit" | "dailyCostLimitUsd"> {
  return {
    dailyTokenLimit: tokens.trim() ? Number(tokens) : null,
    ...(providerReportsCost(provider) ? { dailyCostLimitUsd: cost.trim() ? Number(cost) : null } : {}),
  };
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });

/** One line a member sees about their use of an owner-shared provider account. */
export function ownerUsageText(usage: OwnerProviderUsage | SharedProviderUsage): string {
  const daily = usage.dailyRunLimit ? `${usage.dailyRuns} of ${usage.dailyRunLimit}` : `${usage.dailyRuns}`;
  const active = usage.concurrentRunLimit ? `${usage.activeRuns} of ${usage.concurrentRunLimit}` : `${usage.activeRuns}`;
  const parts = [`${daily} runs today`, `${active} active`];
  if (usage.dailyTokens !== undefined) {
    const tokens = usage.dailyTokens.toLocaleString();
    parts.push(usage.dailyTokenLimit ? `${tokens} of ${usage.dailyTokenLimit.toLocaleString()} tokens` : `${tokens} tokens`);
  }
  if (providerReportsCost(usage.provider) && (usage.dailyCostUsd != null || usage.dailyCostLimitUsd != null)) {
    const limit = usage.dailyCostLimitUsd == null ? undefined : usd.format(usage.dailyCostLimitUsd);
    if (usage.dailyCostUsd == null) {
      parts.push(`No cost reported · ${limit} daily cost limit`);
    } else {
      const cost = usd.format(usage.dailyCostUsd);
      parts.push(limit ? `${cost} of ${limit} daily cost` : `${cost} daily cost`);
    }
    if (usage.provider === "claude" && usage.mode === "owner_subscription") parts.push(CLAUDE_SUBSCRIPTION_COST_NOTE);
  }
  parts.push(`Resets ${new Date(usage.resetsAt).toLocaleString()}`);
  return parts.join(" · ");
}
