import type { ProviderHomeStore } from "./provider-home-store.ts";
import { expect, test, vi } from "vitest";
import { PERSONAL_PROVIDER_LOGIN_TTL_MS } from "../../../packages/contracts/src/personal-providers.ts";
import { createPersonalProviderLogin } from "./personal-provider-login.ts";
import { inspectProviderRelease } from "./provider-lock.ts";
import { loginPrompt, terminalText } from "./providers.ts";

test("an expired or overlong login never resolves a runtime or mounts a home", async () => {
  const now = PERSONAL_PROVIDER_LOGIN_TTL_MS;
  const resolveInstalled = vi.fn();
  const resolve = vi.fn();
  const auth = createPersonalProviderLogin({
    now: () => now,
    runtime: { resolveInstalled },
    homes: { resolve, serialize: async <T>(_home: Parameters<ProviderHomeStore["serialize"]>[0], task: () => Promise<T>) => task() },
  } as unknown as Parameters<typeof createPersonalProviderLogin>[0]);
  const start = {
    action: "start" as const, flowId: crypto.randomUUID(),
    home: { userId: crypto.randomUUID(), homeRef: crypto.randomUUID(), generation: 1 },
  };
  for (const expiresAt of [now, now + PERSONAL_PROVIDER_LOGIN_TTL_MS + 1]) {
    await expect(auth.execute("codex", { ...start, expiresAt })).resolves.toEqual({ state: "failed" });
  }
  expect(resolveInstalled).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
});

test("the personal login parser only returns the provider challenge", () => {
  const codex = inspectProviderRelease("codex")!;
  const claude = inspectProviderRelease("claude")!;
  const raw = "access_token=fixture-secret\rhttps://auth.openai.com/codex/device\rDevice code: EXAM-PLE1\r";
  expect(loginPrompt(codex, terminalText(raw))).toEqual({
    kind: "device", url: "https://auth.openai.com/codex/device", code: "EXAM-PLE1",
  });
  expect(loginPrompt(codex, "https://auth.openai.com/codex/device?token=fixture-secret\nEXAM-PLE1\n")).toBeUndefined();
  expect(loginPrompt(claude, "https://claude.ai/oauth/authorize?access_token=fixture-secret\n")).toBeUndefined();
});
