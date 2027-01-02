import { expect, test, vi } from "vitest";
import type { ActionGateway } from "@ownbot/adapter-kit";
import type { SandboxLifecycle } from "../sandbox/lifecycle.ts";
import { governedProviderLaunch, type CliSandboxAccess } from "./cli-permissions.ts";

vi.mock("./model-gateway.ts", () => ({
  openModelGateway: vi.fn(async (_provider: string, mode: string) => ({ mode, forward: undefined })),
}));
vi.mock("./provider-process.ts", () => ({
  openProviderProcess: vi.fn(async () => ({ exited: Promise.resolve(0), result: Promise.resolve({ clean: true }) })),
}));

const scope = { userId: "user", botId: "bot", threadId: "thread", runId: "run" };

/** Launches `provider` through a fake computer and returns the agent stdio request it sent. */
async function launchRequest(provider: string, modelGateway: CliSandboxAccess["modelGateway"], model: string | null) {
  const openAgentStdio = vi.fn(async () => ({}));
  const lifecycle = {
    run: async (_target: unknown, _permit: unknown, use: (session: unknown) => Promise<void>) => use({
      computer: { generation: 1 }, provider: { openAgentStdio },
      context: { signal: new AbortController().signal, authority: { fence: 1, sessionId: "session", operationId: "operation" } },
      markDirty: () => {}, markUnconfirmed: () => {}, markWorkspacePending: async () => {}, keepAgentAlive: () => {},
    }),
  } as unknown as SandboxLifecycle;
  const gateway = {
    redeem: () => {},
    govern: async (_scope: unknown, action: { execute: (args: unknown, permit: unknown) => Promise<unknown> }) =>
      ({ status: "completed", result: await action.execute(undefined, {}) }),
  } as unknown as ActionGateway;
  const lease = { ...scope, owner: "user", fence: 1 } as unknown as Parameters<typeof governedProviderLaunch>[0]["lease"];
  const { launch, drain } = governedProviderLaunch({ scope: scope as never, gateway, lease, sandbox: { lifecycle, provider, modelGateway } });
  await launch(["acp"], new AbortController().signal, undefined, undefined, model);
  await drain?.();
  return (openAgentStdio.mock.calls[0] as unknown[])[1];
}

test.each(["kimi", "mistral", "copilot"])("a gateway %s launch names the run's catalog model", async (provider) => {
  expect(await launchRequest(provider, "owner_api_key", "fixture-model.2")).toEqual({
    profile: provider, args: ["acp"], modelGateway: "owner_api_key", gatewayModel: "fixture-model.2",
  });
});

test.each([
  ["a provider with its own model setting", "codex", "owner_api_key", "gpt-5.5"],
  ["a provider signed in on the computer", "kimi", undefined, "kimi-for-coding"],
  ["a model id the config cannot carry", "kimi", "owner_api_key", 'kimi"\ndefault_model = "x'],
  ["no model", "mistral", "owner_api_key", null],
] as const)("%s launches without a gateway model", async (_case, provider, mode, model) => {
  expect(await launchRequest(provider, mode, model)).not.toHaveProperty("gatewayModel");
});
