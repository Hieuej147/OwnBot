import { Children } from "react";
import { expect, test, vi } from "vitest";
import { ownerUsageText, providerUsageQuotaInput } from "@ownbot/client-core";
import { OwnerProviderGrantBodySchema, SharedProviderQuotaSchema } from "@ownbot/contracts";
import { UsageQuotaFields } from "./usage-quota-fields";

vi.mock("../shared/form", () => ({ TextField: "TextField" }));

test("both mobile quota forms offer token entry and conditionally show decimal USD entry", () => {
  const values = { tokens: "500", setTokens: vi.fn(), cost: "1.25", setCost: vi.fn() };
  const fields = (provider: "claude" | "codex") => Children.toArray(UsageQuotaFields({ provider, ...values }).props.children);
  expect(fields("claude")).toMatchObject([
    { props: { label: "Daily token limit", value: "500", keyboardType: "number-pad", onChangeText: values.setTokens } },
    { props: { label: "Daily cost limit (USD)", value: "1.25", keyboardType: "decimal-pad", onChangeText: values.setCost } },
  ]);
  expect(fields("codex")).toHaveLength(1);
  const runs = { dailyRunLimit: null, concurrentRunLimit: null };
  const grant = { mode: "owner_subscription", termsVersion: 1 };
  expect(OwnerProviderGrantBodySchema.parse({ ...grant, ...providerUsageQuotaInput("claude", "500", "1.25") }))
    .toMatchObject({ dailyTokenLimit: 500, dailyCostLimitUsd: 1.25 });
  expect(SharedProviderQuotaSchema.parse({ ...runs, ...providerUsageQuotaInput("codex", "", "1.25") }))
    .toEqual({ ...runs, dailyTokenLimit: null });
  expect(SharedProviderQuotaSchema.safeParse({ ...runs, ...providerUsageQuotaInput("claude", "1.5", "0.001") }).success).toBe(false);
});

test("the Providers usage line shows token and reported cost totals and the Claude estimate", () => {
  const usage = {
    provider: "claude", mode: "owner_subscription", dailyRuns: 1, dailyRunLimit: null, activeRuns: 0,
    concurrentRunLimit: null, dailyTokens: 25, dailyTokenLimit: 100, dailyCostUsd: 0,
    dailyCostLimitUsd: 3, resetsAt: "2027-01-01T00:00:00Z",
  } as const;
  expect(ownerUsageText(usage)).toContain("25 of 100 tokens · $0.00 of $3.00 daily cost");
  expect(ownerUsageText(usage)).toContain("Claude subscription cost is an estimate based on API prices.");
  expect(ownerUsageText({ ...usage, dailyCostUsd: null })).toContain("No cost reported · $3.00 daily cost limit");
});
