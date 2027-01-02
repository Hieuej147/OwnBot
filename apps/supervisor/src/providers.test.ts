import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import { PROVIDER_NATIVE_APPROVALS, ProviderIdSchema } from "../../../packages/contracts/src/providers.ts";
import { PROVIDER_SESSIONS } from "../../../packages/adapters/src/providers/index.ts";
import { DOWNLOAD_HOSTS } from "./provider-install.ts";
import { PROVIDER_RELEASES, inspectProviderRelease } from "./provider-lock.ts";
import { ProviderSettingsSchema, type ProviderCommand, type ProviderModels } from "../../../packages/contracts/src/provider-settings.ts";
import { createProviderService, type ProviderStorage } from "./providers.ts";
import { createProviderRuntimeCatalog } from "./provider-runtime-catalog.ts";
import { createUpdateChecks } from "./provider-update-checks.ts";
import { createUpdateState } from "./provider-update-state.ts";
import { createSupervisorApp } from "./server.ts";

test("the OpenCode runtime isolates its configuration and home", () => {
  expect(inspectProviderRelease("opencode")?.home).toEqual(expect.arrayContaining([
    "OPENCODE_CONFIG_DIR=/opt/ownbot/opencode-config", "OPENCODE_DISABLE_PROJECT_CONFIG=1", "OPENCODE_DISABLE_CLAUDE_CODE=1",
    "XDG_DATA_HOME=/opt/ownbot/provider-home",
  ]));
});

test("every provider has a native approval decision and the account flags keep CLI settings isolated", () => {
  expect(Object.keys(PROVIDER_NATIVE_APPROVALS).sort()).toEqual([...ProviderIdSchema.options].sort());
  expect(PROVIDER_NATIVE_APPROVALS.acp).toBe("cli-controlled");
  for (const args of [inspectProviderRelease("claude")?.login, inspectProviderRelease("claude")?.status]) {
    expect(args).toEqual(expect.arrayContaining(["--setting-sources=", "--strict-mcp-config"]));
  }
  expect(inspectProviderRelease("pi")?.catalog.args).toEqual(expect.arrayContaining(["--no-approve", "--no-extensions", "--no-mcp"]));
  expect(inspectProviderRelease("cline")?.catalog.args).toEqual(["--acp", "--auto-approve", "false"]);
});

const antigravityLoginUrl = "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=fake-client&code_challenge=fake-challenge&code_challenge_method=S256&prompt=consent&redirect_uri=http%3A%2F%2Flocalhost%3A53682";

test("the supervisor connects a fake CLI and disconnects its shared login", async () => {
  let installed = false;
  let signedIn = false;
  let send!: (value: Uint8Array) => void;
  let finish!: (result: number) => void;
  let observed!: () => void;
  const completed = new Promise<number>((resolve) => { finish = resolve; });
  const promptObserved = new Promise<void>((resolve) => { observed = resolve; });
  const output = new ReadableStream<Uint8Array>({
    start(controller) {
      send = (value) => controller.enqueue(value);
      void completed.then(() => controller.close());
    },
  });
  const loginUrl = "https://claude.ai/oauth/authorize?code=true&state=public-state";
  const code = "owner-entered-secret";
  const write = vi.fn(async (answer: string) => {
    signedIn = answer === code;
    finish(0);
  });
  const storage: ProviderStorage = {
    installed: async ({ id }) => id === "claude" && installed,
    ready: async () => signedIn,
    models: async () => ({ models: [] }),
    install: async () => { installed = true; },
    connect: async () => ({
      output: { async *[Symbol.asyncIterator]() {
        const reader = output.getReader();
        try {
          for (;;) {
            const item = await reader.read();
            if (item.done) return;
            yield item.value;
            observed();
          }
        } finally { reader.releaseLock(); }
      } },
      completed, write, stop: async () => { finish(1); },
    }),
    setKey: async () => { throw new Error("unexpected key"); },
    disconnect: async () => { signedIn = false; },
  };
  const token = "a".repeat(40);
  const fakeComputer = async (): Promise<never> => { throw new Error("unexpected computer action"); };
  const app = createSupervisorApp({
    token, providers: createProviderService(storage), healthy: async () => true,
    computers: { ensure: fakeComputer, stop: fakeComputer, list: async () => [], listTeams: async () => [] },
  });
  const command = (body: unknown) => app.request("/providers/claude", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const list = async () => ProviderSettingsSchema.parse(await (await app.request("/providers", { headers: { Authorization: `Bearer ${token}` } })).json()).providers;
  expect((await app.request("/providers")).status).toBe(401);
  expect(await list()).toEqual(expect.arrayContaining([expect.objectContaining({ id: "claude", status: "not_installed" })]));
  expect((await command({ action: "install", version: "latest" })).status).toBe(409);
  expect(await (await command({ action: "install", version: "2.1.263" })).json()).toMatchObject({ status: "signed_out" });
  expect(await (await command({ action: "connect" })).json()).toMatchObject({ status: "connecting" });
  send(new TextEncoder().encode(`https://claude.ai/oauth/authorize?access_token=never-export\n${loginUrl}\n`));
  await promptObserved;
  const status = JSON.stringify(await list());
  expect(status).toContain(loginUrl);
  expect(status).not.toContain("never-export");
  const answered = await command({ action: "answer", code });
  expect(answered.status).toBe(200);
  expect(await answered.text()).not.toContain(code);
  expect(write).toHaveBeenCalledExactlyOnceWith(code);
  expect(await list()).toEqual(expect.arrayContaining([expect.objectContaining({ id: "claude", status: "ready" })]));
  expect(await (await command({ action: "disconnect" })).json()).toMatchObject({ status: "signed_out" });
});

test("the supervisor filters expired quota and drops samples from before an account change", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const now = 1_850_000_000_000;
  vi.setSystemTime(now);
  const providers = createProviderService({
    installed: async () => true, ready: async () => true, install: async () => {},
    connect: async () => { throw new Error("Unexpected connect"); },
    models: async () => ({ models: [] }), disconnect: async () => {}, setKey: async () => {},
  });
  const token = "a".repeat(40);
  const fakeComputer = async (): Promise<never> => { throw new Error("Unexpected computer action"); };
  const app = createSupervisorApp({
    token, providers, healthy: async () => true,
    computers: { ensure: fakeComputer, stop: fakeComputer, list: async () => [], listTeams: async () => [] },
  });
  const primary = { kind: "primary", usedPercent: 88, observedAt: now, resetsAt: now / 1000 + 60 };
  const secondary = { kind: "secondary", usedPercent: 49, observedAt: now };
  const report = (windows: unknown[], authorized = true) => app.request("/providers/claude/usage", {
    method: "POST", headers: { "Content-Type": "application/json", ...(authorized ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ sessionStartedAt: now - 1000, windows }),
  });
  expect((await report([primary], false)).status).toBe(401);
  expect((await report([{ ...primary, token: "private" }])).status).toBe(400);
  expect((await report([primary, secondary])).status).toBe(204);
  expect((await providers.status("claude")).usage).toEqual([primary, secondary]);
  vi.setSystemTime(now + 60_000);
  expect((await providers.status("claude")).usage).toEqual([secondary]);

  await providers.command("claude", { action: "disconnect" });
  await report([{ ...secondary, observedAt: Date.now() }]);
  expect((await providers.status("claude")).usage).toBeUndefined();
});

const shortClaudeToken = "z-fake_0123456789abcdefghijklmnopqrstuvwxyzABC";
const shortClaudeUrl = `https://claude.ai/oauth/authorize?${shortClaudeToken}`;

test.each([
  ["copilot", "To sign in, open https://github.com/login/device and enter ABCD-1234\n", { kind: "device", url: "https://github.com/login/device", code: "ABCD-1234" }],
  ["claude", "Opening browser to sign in…\nIf the browser didn't open, visit: \x1b]8;;https://claude.com/cai/oauth/authorize?code=true&client_id=c&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&code_challenge=x&code_challenge_method=S256&state=s\x07https://claude.com/cai/oauth/authorize?code=true&client_id=c&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&code_challenge=x&code_challenge_method=S256&state=s\x1b]8;;\x07\nPaste code here if prompted > ",
    { kind: "url", url: "https://claude.com/cai/oauth/authorize?code=true&client_id=c&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&code_challenge=x&code_challenge_method=S256&state=s", acceptsCode: true }],
  ["claude", `Open: \x1b]8;;${shortClaudeUrl}\x07\x1b[36m${shortClaudeUrl}\x1b[0m\x1b]8;;\x07\r\n`,
    { kind: "url", url: shortClaudeUrl, acceptsCode: true }],
  ["claude", `https://claude.com/cai/oauth/authorize?${shortClaudeToken}\n`,
    { kind: "url", url: `https://claude.com/cai/oauth/authorize?${shortClaudeToken}`, acceptsCode: true }],
  ...[
    `${shortClaudeUrl}&state=s`, `${shortClaudeUrl}=true`, `${shortClaudeUrl}#`,
    shortClaudeUrl.replace("claude.ai", "claude.ai:443"), shortClaudeUrl.replace("claude.ai", "someone@claude.ai"),
    shortClaudeUrl.replace("claude.ai", "claude.ai.example"), shortClaudeUrl.replace("claude.ai", "console.anthropic.com"),
    shortClaudeUrl.replace("/authorize", "/callback"), shortClaudeUrl.replace("/authorize", "/Authorize"),
    shortClaudeUrl.replace(shortClaudeToken, "z-short"),
    shortClaudeUrl.replace(shortClaudeToken, "z-unsafe%2Dencoding"),
  ].map((url) => ["claude", `${url}\n`, undefined] as const),
  ["cline", "[auth] Enter this code in your browser: QWER-TY12\n[auth] https://authkit.cline.bot/device?user_code=QWER-TY12\n",
    { kind: "device", url: "https://authkit.cline.bot/device?user_code=QWER-TY12", code: "QWER-TY12" }],
  ["opencode", "\x1b[?25l\x1b[999D\x1b[J●  Enter code: TXWG-PRBM\n●  https://opencode.ai/console/device?user_code=TXWG-PRBM&client_id=opencode-cli\n◇  Waiting for authorization...\x1b[?25h\n",
    { kind: "device", url: "https://opencode.ai/console/device?user_code=TXWG-PRBM&client_id=opencode-cli", code: "TXWG-PRBM" }],
  ["kimi", '{"type": "verification_url", "data": {"verification_url": "https://www.kimi.com/code/authorize_device?user_code=K7QP-M2XW", "user_code": "K7QP-M2XW"}}\n',
    { kind: "device", url: "https://www.kimi.com/code/authorize_device?user_code=K7QP-M2XW", code: "K7QP-M2XW" }],
  ["grok", "\x1b[1mOpen\x1b[0m \x1b]8;;https://accounts.x.ai/device\x07https://accounts.x.ai/device\x1b]8;;\x07\r\nConfirm this code:\r\n\r\n  QWER-TY12\r\n",
    { kind: "device", url: "https://accounts.x.ai/device", code: "QWER-TY12" }],
  ["cline", "Go to https://app.cline.bot/device\nEnter this code in your browser: 4F7K9Q\n", { kind: "device", url: "https://app.cline.bot/device", code: "4F7K9Q" }],
  ["hermes", "Nous Portal: https://portal.nousresearch.com\nOpen: https://portal.nousresearch.com/device?code=AB12\nIf prompted, enter code: AB12-CD34\n",
    { kind: "device", url: "https://portal.nousresearch.com/device?code=AB12", code: "AB12-CD34" }],
  ["cursor", "Open this page to sign in: https://cursor.com/loginDeepControl?challenge=c&uuid=u&mode=login&redirectTarget=cli\n",
    { kind: "url", url: "https://cursor.com/loginDeepControl?challenge=c&uuid=u&mode=login&redirectTarget=cli", acceptsCode: false }],
  ["devin", "https://evil.example/login\nOpen this page to sign in: https://app.devin.ai/auth/cli?state=s\n", { kind: "url", url: "https://app.devin.ai/auth/cli?state=s", acceptsCode: true }],
  ["antigravity", `Open this link in a browser to log in with Google:\n\n  ${antigravityLoginUrl}\n\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\n`,
    { kind: "url", url: antigravityLoginUrl, acceptsCode: true }],
  ["muse", "Open https://www.meta.ai/device and enter the code.\nDevice code: WXYZ-1234\n", { kind: "device", url: "https://www.meta.ai/device", code: "WXYZ-1234" }],
  ["muse", "Open https://auth.meta.com/oauth/device/?code=WXYZ and enter the code.\nDevice code: WXYZ-1234\n",
    { kind: "device", url: "https://auth.meta.com/oauth/device/?code=WXYZ", code: "WXYZ-1234" }],
] as const)("the sign-in of %s is its first page on the provider's own hosts", async (id, text, login) => {
  let finish!: (result: number) => void;
  const completed = new Promise<number>((resolve) => { finish = resolve; });
  let observed!: () => void;
  const seen = new Promise<void>((resolve) => { observed = resolve; });
  const storage: ProviderStorage = {
    installed: async () => true, ready: async () => false, install: async () => {},
    models: async () => ({ models: [] }),
    connect: async () => ({
      output: { async *[Symbol.asyncIterator]() { yield new TextEncoder().encode(text); observed(); await completed; } },
      completed, write: async () => {}, stop: async () => { finish(1); },
    }),
    setKey: async () => {}, disconnect: async () => {},
  };
  const service = createProviderService(storage);
  await service.command(id, { action: "connect" });
  await seen;
  expect((await service.status(id)).login).toEqual(login);
  await service.command(id, { action: "disconnect" });
  if (id === "antigravity") {
    const release = inspectProviderRelease(id)!;
    expect(release.login).toEqual(["acp", "--login", "--gemini-dir=/opt/ownbot/provider-home", "--app-data-dir=antigravity-acp", "--disable-telemetry"]);
    expect(release.acpSignIn).toBeUndefined();
  }
});

test("Pi takes a key only as NAME=value for one of its key variables", async () => {
  const keys: string[] = [];
  const storage: ProviderStorage = {
    installed: async () => true, ready: async () => keys.length > 0, install: async () => {},
    models: async () => ({ models: [] }),
    connect: async () => { throw new Error("unexpected connect"); },
    setKey: async (_release, key) => { keys.push(key); }, disconnect: async () => {},
  };
  const service = createProviderService(storage);
  for (const key of ["sk-plain", "PATH=/tmp", "OWNBOT_MCP_TOKEN=x", "anthropic_api_key=x"]) {
    await expect(service.command("pi", { action: "key", key })).rejects.toMatchObject({ code: "conflict" });
  }
  expect(await service.command("pi", { action: "key", key: "ANTHROPIC_API_KEY=sk-ant-1" })).toMatchObject({ status: "ready", acceptsKey: true });
  expect(await service.command("deepseek", { action: "key", key: "sk-deep" })).toMatchObject({ status: "ready" });
  expect(keys).toEqual(["ANTHROPIC_API_KEY=sk-ant-1", "sk-deep"]);
});

test("a device sign-in shows nothing until its code is printed, and never a page off the provider's hosts", async () => {
  let finish!: (result: number) => void;
  const completed = new Promise<number>((resolve) => { finish = resolve; });
  let step!: () => void;
  let printed = new Promise<void>((resolve) => { step = resolve; });
  const chunks = ["Open https://evil.example/device and https://app.cline.bot/device\n", "Enter this code in your browser: 4F7K9Q\n"];
  let release!: () => void;
  const gate = () => new Promise<void>((resolve) => { release = resolve; });
  const storage: ProviderStorage = {
    installed: async () => true, ready: async () => false, install: async () => {},
    models: async () => ({ models: [] }),
    connect: async () => ({
      output: { async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) { const next = gate(); yield new TextEncoder().encode(chunk); step(); await next; }
        await completed;
      } },
      completed, write: async () => {}, stop: async () => { release(); finish(1); },
    }),
    setKey: async () => {}, disconnect: async () => {},
  };
  const service = createProviderService(storage);
  await service.command("cline", { action: "connect" });
  await printed;
  expect((await service.status("cline")).login).toBeUndefined();
  printed = new Promise<void>((resolve) => { step = resolve; });
  release();
  await printed;
  expect((await service.status("cline")).login).toEqual({ kind: "device", url: "https://app.cline.bot/device", code: "4F7K9Q" });
  await service.command("cline", { action: "disconnect" });
});

test("OpenCode keeps free models ready while its optional account connects and disconnects", async () => {
  let signedIn = false;
  let approve!: () => void;
  const approval = new Promise<void>((resolve) => { approve = resolve; });
  let promptSeen!: () => void;
  const prompt = new Promise<void>((resolve) => { promptSeen = resolve; });
  const storage: ProviderStorage = {
    installed: async () => true, ready: async () => signedIn, install: async () => {},
    models: async () => ({ models: [{ id: "free", name: "Free", efforts: ["low"] }] }),
    connect: async () => {
      let finish!: (code: number) => void;
      const completed = new Promise<number>((resolve) => { finish = resolve; });
      return {
        output: { async *[Symbol.asyncIterator]() {
          try {
            yield new TextEncoder().encode("\x1b[?25l\x1b[999D\x1b[J●  Enter code: TXWG-PRBM\n●  https://opencode.ai/console/device?user_code=TXWG-PRBM&client_id=opencode-cli\n◇  Waiting for authorization...\x1b[?25h\n");
            promptSeen();
            await approval;
            signedIn = true;
          } finally {
            finish(signedIn ? 0 : 1);
          }
        } },
        completed, write: async () => {}, stop: async () => { finish(1); },
      };
    },
    setKey: async () => {}, disconnect: async () => { signedIn = false; },
  };
  const service = createProviderService(storage);
  expect(await service.status("opencode")).toMatchObject({ status: "ready", signedIn: false, acceptsKey: true, signInOptional: true });
  expect(await service.models("opencode")).toEqual({ models: [{ id: "free", name: "Free", efforts: ["low"] }] });
  expect(await service.command("opencode", { action: "connect" })).toMatchObject({ status: "connecting", signedIn: false });
  await prompt;
  expect(await service.status("opencode")).toMatchObject({
    status: "connecting",
    login: { kind: "device", code: "TXWG-PRBM", url: "https://opencode.ai/console/device?user_code=TXWG-PRBM&client_id=opencode-cli" },
  });
  approve();
  // The login observer clears its active attempt after both the process and output stream finish.
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(await service.status("opencode")).toMatchObject({ status: "ready", signedIn: true });
  expect(await service.command("opencode", { action: "disconnect" })).toMatchObject({ status: "ready", signedIn: false });
  expect(inspectProviderRelease("opencode")).toMatchObject({
    login: ["auth", "login", "opencode", "--standalone", "--method", "device"],
    loginEnv: ["BROWSER=true"], loginFlow: "device", statusJson: ["auth", "list", "--standalone", "--format", "json"],
  });
  expect(await service.status("claude")).toMatchObject({ status: "signed_out" });
});

test("the fake OpenCode CLI stores account state after its approval marker", () => {
  const root = mkdtempSync(join(tmpdir(), "ownbot-opencode-auth-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const dataHome = join(root, "data");
  const approval = join(root, "approved");
  const fixture = fileURLToPath(new URL("../../../packages/testkit/src/fixtures/provider-fakes/acp.mjs", import.meta.url));
  writeFileSync(approval, "approved");
  const run = (args: string[], env = {}) => spawnSync(process.execPath, [fixture, ...args], { env: { PATH: process.env.PATH ?? "", XDG_DATA_HOME: dataHome, ...env }, encoding: "utf8" });
  const login = run(["auth", "login", "opencode", "--standalone", "--method", "device"], { FAKE_OPENCODE_APPROVAL_FILE: approval });
  expect(login.status).toBe(0);
  expect(login.stdout).toContain("Enter code: TXWG-PRBM");
  expect(login.stdout).toContain("https://opencode.ai/console/device?user_code=TXWG-PRBM&client_id=opencode-cli");
  const list = (args: string[]) => run(args);
  expect(list(["auth", "list", "--standalone", "--format", "json"]).stdout).toBe('[{"integration":"opencode","label":"test"}]\n');
  expect(readFileSync(join(dataHome, "opencode", ".ownbot-test-auth"), "utf8")).toBe("approved");
  expect(list(["auth", "logout", "opencode"]).status).toBe(0);
  expect(list(["auth", "list", "--standalone", "--format", "json"]).stdout).toBe("[]\n");
});

test("an optional sign-in provider lists models again after its account changes outside OwnBot", async () => {
  let now = 0;
  let signedIn = false;
  let probes = 0;
  const storage: ProviderStorage = {
    installed: async () => true, ready: async () => signedIn, install: async () => {},
    models: async () => ({ models: [{ id: signedIn ? "paid" : "free", name: `Probe ${++probes}`, efforts: ["low"] }] }),
    connect: async () => { throw new Error("not used"); }, setKey: async () => {}, disconnect: async () => {},
  };
  const service = createProviderService(storage, undefined, { now: () => now });
  expect(await service.status("opencode")).toMatchObject({ signedIn: false });
  expect((await service.models("opencode")).models[0]?.id).toBe("free");
  expect((await service.models("opencode")).models[0]?.id).toBe("free");

  signedIn = true;
  now += 31_000;
  await service.status("opencode");
  expect(await service.status("opencode")).toMatchObject({ signedIn: true });
  expect((await service.models("opencode")).models[0]?.id).toBe("paid");
  expect(probes).toBe(2);
});

test("model discovery requires readiness and caches a successful probe until the account changes", async () => {
  const thirtyDays = 30 * 24 * 60 * 60_000;
  let now = 0;
  let installed = false;
  let ready = false;
  const inspectInstallation = vi.fn(async () => installed);
  const inspectReadiness = vi.fn(async () => ready);
  const catalog: ProviderModels = { models: [{ id: "sonnet", name: "Sonnet", efforts: ["high"] }] };
  const models = vi.fn(async () => catalog);
  const service = createProviderService({
    installed: inspectInstallation,
    ready: inspectReadiness,
    install: async () => { installed = true; },
    connect: async () => { throw new Error("unexpected connect"); },
    models,
    disconnect: async () => { ready = false; },
    setKey: async () => { ready = true; },
  }, undefined, { now: () => now });
  const token = "a".repeat(40);
  const fakeComputer = async (): Promise<never> => { throw new Error("unexpected computer action"); };
  const app = createSupervisorApp({
    token, providers: service, healthy: async () => true,
    computers: { ensure: fakeComputer, stop: fakeComputer, list: async () => [], listTeams: async () => [] },
  });
  const url = "/providers/claude/models";
  const get = () => app.request(url, { headers: { Authorization: `Bearer ${token}` } });
  expect((await app.request(url)).status).toBe(401);
  expect((await get()).status).toBe(409);
  await service.command("claude", { action: "install", version: "2.1.263" });
  expect((await get()).status).toBe(409);
  expect(models).not.toHaveBeenCalled();

  await service.command("claude", { action: "key", key: "first-key" });
  const responses = await Promise.all([get(), get()]);
  for (const response of responses) {
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(catalog);
  }
  inspectInstallation.mockClear();
  inspectReadiness.mockClear();
  expect(await (await get()).json()).toEqual(catalog);
  expect(models).toHaveBeenCalledTimes(1);
  expect(inspectInstallation).toHaveBeenCalledOnce();
  expect(inspectReadiness).not.toHaveBeenCalled();

  now = thirtyDays - 1;
  expect(await (await get()).json()).toEqual(catalog);
  expect(inspectReadiness).not.toHaveBeenCalled();
  expect(models).toHaveBeenCalledTimes(1);

  inspectInstallation.mockClear();
  now += 1;
  expect(await (await get()).json()).toEqual(catalog);
  expect(inspectInstallation).toHaveBeenCalledOnce();
  expect(inspectReadiness).toHaveBeenCalledOnce();
  expect(models).toHaveBeenCalledTimes(2);

  await service.command("claude", { action: "key", key: "second-key" });
  expect((await get()).status).toBe(200);
  expect(models).toHaveBeenCalledTimes(3);
  await service.command("claude", { action: "disconnect" });
  expect((await get()).status).toBe(409);
});

function modelCacheFixture() {
  const directory = mkdtempSync(join(tmpdir(), "ownbot-provider-models-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "provider-models.json");
  const pin = inspectProviderRelease("claude")!;
  const catalog: ProviderModels = { models: [{ id: "example", name: "Example model", efforts: [] }] };
  let finishLogin!: (code: number) => void;
  const completed = new Promise<number>((resolve) => { finishLogin = resolve; });
  onTestFinished(() => { finishLogin(0); });
  const verified = new Set([pin.version]);
  const storage = {
    installed: vi.fn<ProviderStorage["installed"]>(async ({ version }) => verified.has(version)),
    ready: vi.fn<ProviderStorage["ready"]>().mockResolvedValue(true),
    install: vi.fn<ProviderStorage["install"]>(async ({ version }) => { verified.add(version); }),
    connect: vi.fn<ProviderStorage["connect"]>(async () => ({
      output: { async *[Symbol.asyncIterator]() {} }, completed,
      write: async () => {}, stop: async () => { finishLogin(0); },
    })),
    models: vi.fn<ProviderStorage["models"]>().mockResolvedValue(catalog),
    disconnect: vi.fn<ProviderStorage["disconnect"]>().mockResolvedValue(undefined),
    setKey: vi.fn<ProviderStorage["setKey"]>().mockResolvedValue(undefined),
  };
  return { file, pin, catalog, verified, storage };
}

test("a restarted provider service verifies the active installation and returns only persisted model data", async () => {
  const { file, pin, catalog, storage } = modelCacheFixture();
  const runtime = createProviderRuntimeCatalog(storage.installed, [pin]);
  const options = { modelCacheFile: file, now: () => 1000 };
  const first = createProviderService(storage, runtime, options);
  const key = "fake-key-for-model-cache-test";
  await first.command(pin.id, { action: "key", key });
  expect(storage.setKey).toHaveBeenCalledExactlyOnceWith(pin, key);
  expect(await first.models(pin.id)).toEqual(catalog);
  const contents = readFileSync(file, "utf8");
  expect(contents).not.toContain(key);
  expect(JSON.parse(contents)).toEqual({ [pin.id]: { version: pin.version, fetchedAt: 1000, models: catalog } });
  expect(statSync(file).mode & 0o777).toBe(0o600);

  storage.installed.mockClear();
  storage.ready.mockClear();
  storage.models.mockClear();
  const restarted = createProviderService(storage, createProviderRuntimeCatalog(storage.installed, [pin]), options);
  expect(await restarted.models(pin.id)).toEqual(catalog);
  expect(storage.installed).toHaveBeenCalledExactlyOnceWith(pin);
  expect(storage.ready).not.toHaveBeenCalled();
  expect(storage.models).not.toHaveBeenCalled();
});

test("the offline Claude catalog skips account readiness and replaces a home-backed cache", async () => {
  const { file, pin, catalog, storage } = modelCacheFixture();
  const runtime = createProviderRuntimeCatalog(storage.installed, [pin]);
  const service = createProviderService(storage, runtime, { modelCacheFile: file });
  await service.models(pin.id);
  storage.ready.mockClear();
  storage.models.mockClear();
  const bundled: ProviderModels = { models: [{ id: "sonnet", name: "Sonnet", efforts: ["high"] }] };
  storage.models.mockResolvedValueOnce(bundled);
  expect(await service.models(pin.id, true)).toEqual(bundled);
  expect(await service.models(pin.id, true)).toEqual(bundled);
  expect(storage.models).toHaveBeenCalledExactlyOnceWith(pin, true);
  expect(storage.ready).not.toHaveBeenCalled();
  expect(await service.models(pin.id)).toEqual(catalog);
});

test("model discovery overwrites the saved list when the installed version changes", async () => {
  const { file, pin, catalog, verified, storage } = modelCacheFixture();
  const newer = { ...pin, version: "999.0.0" };
  const runtime = createProviderRuntimeCatalog(storage.installed, [pin, newer]);
  const service = createProviderService(storage, runtime, { modelCacheFile: file, now: () => 1000 });
  expect(await service.models(pin.id)).toEqual(catalog);

  verified.add(newer.version);
  const updated: ProviderModels = { models: [{ id: "updated", name: "Updated model", efforts: [] }] };
  storage.models.mockResolvedValueOnce(updated);
  expect(await service.models(pin.id)).toEqual(updated);
  expect(storage.models.mock.calls).toEqual([[pin], [newer]]);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ [pin.id]: { version: newer.version, fetchedAt: 1000, models: updated } });
});

const nextModelTestVersion = "999.0.0";
test.each([
  { action: "connect" }, { action: "key", key: "fake-replacement-key" }, { action: "disconnect" },
  { action: "install", version: nextModelTestVersion }, { action: "update", version: nextModelTestVersion },
  { action: "rollback", version: "2.1.263" }, { action: "skip", version: nextModelTestVersion }, { action: "refresh_models" },
] satisfies ProviderCommand[])("$action deletes the provider's saved model list", async (command) => {
  const { file, pin, verified, storage } = modelCacheFixture();
  const version = nextModelTestVersion;
  const newer = { ...pin, version, artifacts: {
    x64: { url: pin.artifacts.x64.url, sha512: "a".repeat(128) },
    arm64: { url: pin.artifacts.arm64.url, sha512: "b".repeat(128) },
  } };
  const runtime = createProviderRuntimeCatalog(storage.installed, [pin, newer]);
  const options = { modelCacheFile: file };
  const service = createProviderService(storage, runtime, options);
  if (command.action === "rollback") {
    await runtime.install(newer, pin, async () => { verified.add(version); });
  }
  await service.models(pin.id);
  storage.ready.mockClear();
  const target = command.action === "refresh_models" ? createProviderService(storage, runtime, options) : service;
  await target.command(pin.id, command);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({});
  expect(storage.models).toHaveBeenCalledTimes(1);
  if (command.action === "refresh_models") {
    expect(storage.ready).not.toHaveBeenCalled();
    await target.models(pin.id);
    expect(storage.models).toHaveBeenCalledTimes(2);
  }
});

test("a signed-out readiness check removes a saved list for the same version", async () => {
  const { file, pin, storage } = modelCacheFixture();
  const runtime = createProviderRuntimeCatalog(storage.installed, [pin]);
  const options = { modelCacheFile: file };
  await createProviderService(storage, runtime, options).models(pin.id);
  storage.ready.mockResolvedValue(false);
  const service = createProviderService(storage, runtime, options);
  expect(await service.status(pin.id)).toMatchObject({ status: "signed_out" });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({});
  await expect(service.models(pin.id)).rejects.toMatchObject({ code: "conflict" });
  expect(storage.models).toHaveBeenCalledTimes(1);
});

test("refresh discards an in-flight model probe before another request can fetch", async () => {
  const { file, pin, catalog, storage } = modelCacheFixture();
  const runtime = createProviderRuntimeCatalog(storage.installed, [pin]);
  const service = createProviderService(storage, runtime, { modelCacheFile: file });
  let signalStarted!: () => void;
  let finishProbe!: (value: ProviderModels) => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  const pending = new Promise<ProviderModels>((resolve) => { finishProbe = resolve; });
  storage.models.mockImplementationOnce(() => { signalStarted(); return pending; });
  const first = service.models(pin.id);
  await started;
  await service.command(pin.id, { action: "refresh_models" });
  expect(storage.ready).toHaveBeenCalledTimes(1);

  const updated: ProviderModels = { models: [{ id: "updated", name: "Updated model", efforts: [] }] };
  storage.models.mockResolvedValueOnce(updated);
  const second = service.models(pin.id);
  expect(storage.models).toHaveBeenCalledTimes(1);
  finishProbe(catalog);
  expect(await first).toEqual(catalog);
  expect(await second).toEqual(updated);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ [pin.id]: { models: updated } });
});

test("an update waits for existing readiness and keeps polling and rollback out of its probe", async () => {
  const pin = inspectProviderRelease("codex")!;
  const version = "999.0.0";
  const candidate = { version, notesUrl: `https://github.com/openai/codex/releases/tag/rust-v${version}`, artifacts: {
    x64: { ...pin.artifacts.x64, url: pin.artifacts.x64.url.replaceAll(pin.version, version) },
    arm64: { ...pin.artifacts.arm64, url: pin.artifacts.arm64.url.replaceAll(pin.version, version) },
  } };
  const store = createUpdateState();
  store.write((state) => ({ ...state, enabled: true, checks: { codex: { candidate, triedAt: 0 } } }));
  let signalReady!: () => void;
  let finishReady!: (ready: boolean) => void;
  let signalProbe!: () => void;
  let finishProbe!: () => void;
  const readyStarted = new Promise<void>((resolve) => { signalReady = resolve; });
  const readyFinished = new Promise<boolean>((resolve) => { finishReady = resolve; });
  const probeStarted = new Promise<void>((resolve) => { signalProbe = resolve; });
  const probeFinished = new Promise<void>((resolve) => { finishProbe = resolve; });
  const ready = vi.fn<ProviderStorage["ready"]>().mockImplementationOnce(() => { signalReady(); return readyFinished; }).mockResolvedValue(true);
  const install = vi.fn<ProviderStorage["install"]>(async (_release, stage) => {
    stage?.("version");
    signalProbe();
    await probeFinished;
  });
  const storage: ProviderStorage = {
    installed: async () => true, ready, install,
    connect: async () => { throw new Error("Unexpected connect"); },
    models: async () => ({ models: [] }), disconnect: async () => {}, setKey: async () => {},
  };
  const runtime = createProviderRuntimeCatalog(storage.installed, [pin], { store, checks: createUpdateChecks(store, async () => true) });
  const service = createProviderService(storage, runtime);
  const original = service.status(pin.id);
  await readyStarted;
  const pending = service.command(pin.id, { action: "update", version });
  expect(await service.status(pin.id)).toMatchObject({ version: pin.version });
  expect(install).not.toHaveBeenCalled();
  finishReady(true);
  await original;
  await probeStarted;
  expect(await service.status(pin.id)).toMatchObject({ version: pin.version, installTask: { stage: "version", failed: false } });
  expect(ready).toHaveBeenCalledTimes(1);
  await expect(service.models(pin.id)).rejects.toMatchObject({ code: "conflict" });
  await expect(service.command(pin.id, { action: "rollback", version: pin.version })).rejects.toMatchObject({ code: "conflict" });
  finishProbe();
  expect(await pending).toMatchObject({ version, previousVersion: pin.version });
  await service.command(pin.id, { action: "rollback", version: pin.version });
  // The newer release is offered as the update again: Update covers it, so there is no second way back.
  const rolledBack = await service.status(pin.id);
  expect(rolledBack).toMatchObject({ version: pin.version, updateVersion: version });
  expect(rolledBack.previousVersion).toBeUndefined();
});

test("the provider list reuses a recent sign-in check, checks again after a change, and refreshes an old one in the background", async () => {
  const pin = inspectProviderRelease("codex")!;
  let signedIn = true;
  const ready = vi.fn<ProviderStorage["ready"]>(async () => signedIn);
  const storage: ProviderStorage = {
    installed: async () => true, ready, install: async () => {},
    connect: async () => { throw new Error("Unexpected connect"); },
    models: async () => ({ models: [] }), disconnect: async () => { signedIn = false; }, setKey: async () => {},
  };
  const service = createProviderService(storage, createProviderRuntimeCatalog(storage.installed, [pin]));
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    expect(await service.status(pin.id)).toMatchObject({ status: "ready" });
    await service.list();
    await service.list();
    expect(ready).toHaveBeenCalledTimes(1);

    await service.command(pin.id, { action: "disconnect" });
    expect(await service.status(pin.id)).toMatchObject({ status: "signed_out" });
    const checks = ready.mock.calls.length;
    expect(await service.status(pin.id)).toMatchObject({ status: "signed_out" });
    expect(ready).toHaveBeenCalledTimes(checks);

    // Signed in again outside OwnBot: an old answer is still served while a fresh check runs.
    signedIn = true;
    vi.setSystemTime(Date.now() + 31_000);
    expect(await service.status(pin.id)).toMatchObject({ status: "signed_out" });
    expect(ready).toHaveBeenCalledTimes(checks + 1);
    await vi.waitFor(async () => expect(await service.status(pin.id)).toMatchObject({ status: "ready" }));
  } finally {
    vi.useRealTimers();
  }
});

test("Antigravity and Kimi count as signed in by their token files only, not by the files they write at every start", () => {
  expect(inspectProviderRelease("antigravity")).toMatchObject({ signedInFile: "/opt/ownbot/provider-home/antigravity-acp/antigravity-oauth-token" });
  expect(inspectProviderRelease("kimi")).toMatchObject({ signedInFile: "/opt/ownbot/provider-home/.kimi/credentials/kimi-code.json" });
});

test("Cline can write its settings and Copilot keeps the pinned sign-in and ACP arguments", () => {
  expect(inspectProviderRelease("cline")).toMatchObject({ isolation: { mounts: [] } });
  expect(inspectProviderRelease("copilot")).toMatchObject({
    login: ["login", "--device-code"], catalog: { args: ["--acp", "--no-auto-update"] },
  });
});

test("every pinned artifact comes from an allowed download host with a sha256, and every provider but the custom ACP agent has a release and an adapter", () => {
  const artifacts = PROVIDER_RELEASES.flatMap((release) => [
    release.artifacts.x64, release.artifacts.arm64,
    ...(release.python ? [release.python.source, ...release.python.wheels.x64, ...release.python.wheels.arm64] : []),
  ]);
  for (const artifact of artifacts) {
    const url = new URL(artifact.url);
    expect(url.protocol, artifact.url).toBe("https:");
    expect(DOWNLOAD_HOSTS.has(url.hostname), artifact.url).toBe(true);
    expect(artifact.sha256, artifact.url).toMatch(/^[0-9a-f]{64}$/);
  }
  expect(new Set(PROVIDER_RELEASES.map(({ id, version }) => `${id}:${version}`)).size).toBe(PROVIDER_RELEASES.length);
  // Claude's own auto memory stays off: the bot's memory is OwnBot's.
  expect(PROVIDER_RELEASES.find((release) => release.id === "claude")!.home).toContain("CLAUDE_CODE_DISABLE_AUTO_MEMORY=1");
  const missing = ProviderIdSchema.options.filter((id) => !inspectProviderRelease(id) || !PROVIDER_SESSIONS[id]);
  expect(missing).toEqual(["acp"]);
});
