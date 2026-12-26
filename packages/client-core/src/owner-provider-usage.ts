import type { OwnerProviderUsage } from "@ownbot/contracts";

/** One line a member sees about their use of an owner-shared provider account. */
export function ownerUsageText(usage: OwnerProviderUsage): string {
  const daily = usage.dailyRunLimit ? `${usage.dailyRuns} of ${usage.dailyRunLimit}` : `${usage.dailyRuns}`;
  const active = usage.concurrentRunLimit ? `${usage.activeRuns} of ${usage.concurrentRunLimit}` : `${usage.activeRuns}`;
  return `${daily} runs today · ${active} active · Resets ${new Date(usage.resetsAt).toLocaleString()}`;
}
