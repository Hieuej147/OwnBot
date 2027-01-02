import { expect, test } from "vitest";
import { GatewaySignInCommandSchema, GatewaySignInFlowSchema, GatewaySignInStatusResultSchema } from "./gateway-sign-in.ts";
import { DEFAULT_PROVIDER_NATIVE_TOOL_MODE, GatewayApiKeyProviderSchema } from "./providers.ts";

test("members get the provider's native tools until the owner turns them off", () => {
  expect(DEFAULT_PROVIDER_NATIVE_TOOL_MODE).toBe("native_on");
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
