import type { ProviderHomeStore } from "./provider-home-store.ts";
import { expect, test, vi } from "vitest";
import { PERSONAL_PROVIDER_LOGIN_TTL_MS } from "../../../packages/contracts/src/personal-providers.ts";
import { PERSONAL_SIGN_IN_PROVIDERS, type ProviderId } from "../../../packages/contracts/src/providers.ts";
import { createPersonalProviderLogin, personalLoginPrompt } from "./personal-provider-login.ts";
import { providerLoginCommand } from "./provider-docker.ts";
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
  const opencode = inspectProviderRelease("opencode")!;
  expect(personalLoginPrompt(opencode, "https://opencode.ai/console/device?access_token=fixture-secret\nDevice code: EXAM-PLE1\n")).toBeUndefined();
});

const browserFlows = [
  ["claude", "https://claude.ai/oauth/authorize?code=true&state=example\n", "url", true],
  ["codex", "https://auth.openai.com/codex/device\nDevice code: EXAM-PLE1\n", "device", false],
  ["opencode", "Enter code: EXAM-PLE1\nhttps://opencode.ai/console/device?user_code=EXAM-PLE1&client_id=opencode-cli\n", "device", false],
  ["antigravity", "https://accounts.google.com/o/oauth2/auth?access_type=offline&code_challenge=example\n", "url", true],
  ["cursor", "https://cursor.com/loginDeepControl?challenge=example&uuid=example&mode=login&redirectTarget=cli\n", "url", false],
  ["cline", "https://authkit.cline.bot/device?user_code=EXAM-PLE1\nDevice code: EXAM-PLE1\n", "device", false],
  ["kimi", '{"type":"verification_url","data":{"verification_url":"https://www.kimi.com/code/authorize_device","user_code":"EXAM-PLE1"}}\n', "device", false],
  ["devin", "Open this page to sign in: https://app.devin.ai/auth/cli?state=example\n", "url", true],
  ["copilot", "Open https://github.com/login/device and enter EXAM-PLE1\n", "device", false],
  ["mistral", "Open this page to sign in: https://console.mistral.ai/auth?state=example\n", "url", true],
  ["hermes", "Nous Portal: https://portal.nousresearch.com\nOpen: https://portal.nousresearch.com/device?code=EXAM\nDevice code: EXAM-PLE1\n", "device", false],
  ["grok", "https://accounts.x.ai/device\nConfirm this code:\nEXAM-PLE1\n", "device", false],
  ["muse", "Open https://www.meta.ai/device and enter the code.\nDevice code: EXAM-PLE1\n", "device", false],
] as const satisfies readonly (readonly [ProviderId, string, "url" | "device", boolean])[];

const keyFlows = [
  ["pi", "OPENAI_API_KEY=example-key", true],
  ["inception", "example-key", false],
  ["deepseek", "example-key", false],
  ["openrouter", "example-key", false],
] as const;

test("every personal provider has a fixture and can use an installed release", async () => {
  expect(new Set([...browserFlows, ...keyFlows].map(([provider]) => provider))).toEqual(new Set(PERSONAL_SIGN_IN_PROVIDERS));
  const resolveInstalled = vi.fn(async (provider: ProviderId) => inspectProviderRelease(provider));
  const auth = createPersonalProviderLogin({ runtime: { resolveInstalled } } as unknown as Parameters<typeof createPersonalProviderLogin>[0]);
  const available = await auth.available();
  expect(available).toEqual(PERSONAL_SIGN_IN_PROVIDERS);
  expect(available).not.toContain("acp");
});

test.each(browserFlows)("%s can start its owner login command and return a member challenge", (provider, output, kind, acceptsCode) => {
  const release = inspectProviderRelease(provider)!;
  expect(providerLoginCommand(release)).toBeDefined();
  const challenge = personalLoginPrompt(release, terminalText(output));
  expect(challenge?.kind).toBe(kind);
  if (challenge?.kind === "url") expect(challenge.acceptsCode).toBe(acceptsCode);
  if (challenge?.kind === "device") expect(challenge.code).toBe("EXAM-PLE1");
});

test.each(keyFlows)("%s writes its typed key only to the scoped personal volume", async (provider, key, named) => {
  const release = inspectProviderRelease(provider)!;
  const home = { userId: crypto.randomUUID(), homeRef: crypto.randomUUID(), generation: 1 };
  const resolve = vi.fn(async () => "personal-volume");
  const saveKey = vi.fn();
  const remove = vi.fn();
  const auth = createPersonalProviderLogin({
    config: { deployment: "test" }, engine: { inspectContainer: async () => undefined, inspectNetwork: async () => undefined },
    runtime: { resolveInstalled: async () => release },
    homes: { resolve, remove, serialize: async <T>(_home: typeof home, task: () => Promise<T>) => task() },
    saveKey,
  } as unknown as Parameters<typeof createPersonalProviderLogin>[0]);
  const flow = { home, flowId: crypto.randomUUID(), expiresAt: Date.now() + PERSONAL_PROVIDER_LOGIN_TTL_MS };
  try {
    expect(await auth.execute(provider, { ...flow, action: "start" })).toEqual({ state: "connecting", challenge: { kind: "key", named } });
    expect(resolve).toHaveBeenCalledWith(provider, home, true);
    await expect(auth.execute(provider, { ...flow, action: "answer", code: key })).rejects.toMatchObject({ code: "conflict" });
    expect(saveKey).not.toHaveBeenCalled();
    expect(await auth.execute(provider, { ...flow, action: "save_key", key })).toEqual({ state: "ready" });
    expect(saveKey).toHaveBeenCalledExactlyOnceWith(release, "personal-volume", key);
  } finally {
    await auth.execute(provider, { home, action: "remove" });
  }
  expect(remove).toHaveBeenCalledWith(provider, home);
});
