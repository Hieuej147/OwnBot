import { expect, test } from "vitest";
import { GatewaySignInCommandSchema, GatewaySignInFlowSchema, GatewaySignInStatusResultSchema } from "./gateway-sign-in.ts";
import { DAILY_COST_LIMIT_USD_MAX, DAILY_COST_LIMIT_USD_MIN, DAILY_TOKEN_LIMIT_MAX, DEFAULT_PROVIDER_NATIVE_TOOL_MODE, GatewayApiKeyProviderSchema, OwnerProviderGrantBodySchema, OwnerProviderUsageSchema, SharedProviderQuotaSchema, SharedProviderUsageSchema, providerReportsCost } from "./providers.ts";

test("members get the provider's native tools until the owner turns them off", () => {
  expect(DEFAULT_PROVIDER_NATIVE_TOOL_MODE).toBe("native_on");
});

test("provider quotas accept omitted and unlimited usage limits and share the same numeric ranges", () => {
  const runs = { dailyRunLimit: null, concurrentRunLimit: null };
  const grant = { mode: "owner_subscription", termsVersion: 1 };
  for (const limits of [{}, { dailyTokenLimit: null, dailyCostLimitUsd: null },
    { dailyTokenLimit: 1, dailyCostLimitUsd: DAILY_COST_LIMIT_USD_MIN },
    { dailyTokenLimit: DAILY_TOKEN_LIMIT_MAX, dailyCostLimitUsd: DAILY_COST_LIMIT_USD_MAX }]) {
    expect(SharedProviderQuotaSchema.parse({ ...runs, ...limits })).toEqual({ ...runs, ...limits });
    expect(OwnerProviderGrantBodySchema.parse({ ...grant, ...limits })).toEqual({ ...grant, ...limits });
  }
  for (const invalid of [{ dailyTokenLimit: 0 }, { dailyTokenLimit: 1.5 }, { dailyTokenLimit: DAILY_TOKEN_LIMIT_MAX + 1 },
    { dailyCostLimitUsd: 0 }, { dailyCostLimitUsd: DAILY_COST_LIMIT_USD_MAX + 1 }, { dailyCostLimitUsd: "2.50" }]) {
    expect(SharedProviderQuotaSchema.safeParse({ ...runs, ...invalid }).success).toBe(false);
    expect(OwnerProviderGrantBodySchema.safeParse({ ...grant, ...invalid }).success).toBe(false);
  }
});

test("provider usage accepts old responses and distinguishes unknown cost from zero", () => {
  const runs = { provider: "claude", dailyRunLimit: null, concurrentRunLimit: null, resetsAt: "2027-01-01T00:00:00Z", dailyRuns: 1, activeRuns: 0 };
  expect(OwnerProviderUsageSchema.parse({ ...runs, mode: "owner_subscription" })).not.toHaveProperty("dailyCostUsd");
  expect(SharedProviderUsageSchema.parse({ ...runs, mode: "shared", dailyTokens: 123, dailyCostUsd: 0 })).toMatchObject({ dailyTokens: 123, dailyCostUsd: 0 });
  expect(SharedProviderUsageSchema.parse({ ...runs, mode: "shared", dailyTokens: 123, dailyCostUsd: null })).toHaveProperty("dailyCostUsd", null);
});

test("the cost capability follows the adapter's usage reporting", () => {
  for (const provider of ["claude", "pi", "deepseek", "opencode", "acp"] as const) expect(providerReportsCost(provider)).toBe(true);
  for (const provider of ["codex", "muse"] as const) expect(providerReportsCost(provider)).toBe(false);
});

test.each(GatewayApiKeyProviderSchema.options)("gateway commands and status accept %s API-key sign-in", (provider) => {
  expect(GatewaySignInCommandSchema.parse({
    action: "start", provider, userId: crypto.randomUUID(), session: "a".repeat(64),
  })).toMatchObject({ provider });
  expect(GatewaySignInStatusResultSchema.parse({ [provider]: { state: "not_connected", canConnect: true } }))
    .toEqual({ [provider]: { state: "not_connected", canConnect: true } });
});

test.each(["api_key", "mistral_api_key"] as const)("the %s challenge carries the encryption key and nonce", (kind) => {
  const flow = { id: crypto.randomUUID(), expiresAt: Date.now() + 1000, state: "connecting",
    challenge: { kind, publicKey: "Zml4dHVyZQ==" }, nonce: "a".repeat(64) };
  expect(GatewaySignInFlowSchema.parse(flow)).toEqual(flow);
  expect(GatewaySignInFlowSchema.safeParse({ ...flow, challenge: { ...flow.challenge, apiKey: "fixture-key" } }).success).toBe(false);
});
