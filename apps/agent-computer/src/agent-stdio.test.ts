import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { duplexPair } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { AGENT_NAMED_KEY, agentKeyEnvironment, authorityPayload, CODEX_KEY_FLAGS, OPENCODE_GO_KEY, type SandboxAuthority } from "../../../packages/contracts/src/sandbox.ts";
import { agentAuthorityDeadline, agentCatalog, agentLaunchArguments, agentLaunchEnvironment, serveAgentStdio } from "./agent-stdio.ts";
import { createAuthorityCheck } from "./authority.ts";

const providerHome = "/opt/ownbot/provider-home";

test.each([
  ["a CLI that keeps its own model setting", { profile: "claude", modelGateway: "shared", gatewayModel: "fixture-model" }, "unknown_profile"],
  ["a CLI signed in on the computer", { profile: "kimi", gatewayModel: "fixture-model" }, "unknown_profile"],
  ["a model id a config cannot carry", { profile: "kimi", modelGateway: "owner_api_key", gatewayModel: 'x"\ny' }, "invalid_request"],
] as const)("the computer refuses a gateway model for %s before it starts anything", async (_case, request, code) => {
  const [socket, worker] = duplexPair();
  const openDirectory = vi.fn();
  const served = serveAgentStdio(socket, {
    catalog: new Map([["claude", { command: "/bin/false", args: [], modelGateway: true }], ["kimi", { command: "/bin/false", args: [] }]]),
    workspace: { openDirectory } as never, checkAuthority: () => true,
  });
  const authority: SandboxAuthority = {
    userId: crypto.randomUUID(), botId: crypto.randomUUID(), generation: 1, fence: 1, runId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(), operationId: crypto.randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 15_000,
  };
  worker.write(JSON.stringify({ authority, signature: "a".repeat(64), ...request }) + "\n");
  const [line] = await once(createInterface({ input: worker }), "line") as [string];
  await served;
  expect(JSON.parse(line)).toEqual({ type: "error", code });
  expect(openDirectory).not.toHaveBeenCalled();
});

function managedProfile(provider: string, settings: string[] = []) {
  return agentCatalog(new Map(), {
    OWNBOT_AGENT_PROVIDER: provider,
    OWNBOT_AGENT_ENTRY: `/opt/ownbot/provider-runtime/${provider}`,
    OWNBOT_AGENT_ENV: JSON.stringify([`HOME=${providerHome}`, ...settings]),
  }).get(provider)!;
}

test.each([
  ["claude", "CLAUDE_CODE_SHELL"], ["cline", "SHELL"], ["mistral", "SHELL"],
])("%s receives its shell override and retains its login home", (provider, setting) => {
  expect(managedProfile(provider, ["DO_NOT_TRACK=1"])).toMatchObject({
    command: `/opt/ownbot/provider-runtime/${provider}`,
    args: [],
    env: { HOME: providerHome, DO_NOT_TRACK: "1", [setting]: "/opt/ownbot/bin/jailed-bash" },
  });
});

test.each(["codex", "antigravity", "cursor", "kimi", "devin", "copilot", "hermes", "grok", "muse"])(
  "%s gets the shell shim as its shell and ahead of the normal command path",
  (provider) => {
    const path = "/usr/local/bin:/usr/bin:/bin:/workspace/.local/bin";
    expect(managedProfile(provider).env?.PATH).toBe(`/opt/ownbot/shell-shims:${path}`);
    expect(managedProfile(provider, ["PATH=/usr/bin:/bin"]).env?.PATH).toBe("/opt/ownbot/shell-shims:/usr/bin:/bin");
    expect(managedProfile(provider, ["SHELL=/bin/bash"]).env?.SHELL).toBe("/opt/ownbot/shell-shims/bash");
    expect(managedProfile(provider).env?.HOME).toBe(providerHome);
  },
);

test("the CLI user's login shell is the jailed shell shim", () => {
  // Codex runs commands with the passwd login shell by absolute path, so a PATH shim alone misses it.
  const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  expect(dockerfile).toMatch(/useradd --uid 1000 [^\n]*--shell \/opt\/ownbot\/shell-shims\/bash ownbot /);
});

test.each(["pi", "inception", "deepseek", "openrouter"])("%s preserves Pi's configuration directory", (provider) => {
  const piDir = `${providerHome}/.pi/agent`;
  expect(managedProfile(provider, [`PI_CODING_AGENT_DIR=${piDir}`]).env).toEqual({
    HOME: providerHome, PI_CODING_AGENT_DIR: piDir,
  });
});

test("Pi accepts the supervisor's named API key setting", () => {
  const profile = agentCatalog(new Map(), {
    OWNBOT_AGENT_PROVIDER: "pi", OWNBOT_AGENT_ENTRY: "/opt/ownbot/provider-runtime/pi",
    OWNBOT_AGENT_KEY_ENV: AGENT_NAMED_KEY, OWNBOT_AGENT_TEAM_KEY: "1",
  }).get("pi");
  expect(profile).toMatchObject({ keyEnv: AGENT_NAMED_KEY, teamKey: true });
});

test.each([undefined, "fixture-key"])("OpenCode keeps its configured shell and permissions with key %s", (key) => {
  const permissions = [{ action: "shell", resource: "*", effect: "ask" }];
  const profile = managedProfile("opencode", [`${OPENCODE_GO_KEY}=${JSON.stringify({ permissions })}`]);
  const env = agentLaunchEnvironment(profile, key ? agentKeyEnvironment(OPENCODE_GO_KEY, key) : {});
  expect(env.HOME).toBe(providerHome);
  expect(JSON.parse(env[OPENCODE_GO_KEY]!)).toEqual({
    shell: "/opt/ownbot/bin/jailed-bash",
    permissions,
    ...(key ? { provider: { "opencode-go": { options: { apiKey: key } } } } : {}),
  });
});

test("Codex uses the key provider only when a key is loaded, and other CLIs keep their arguments", () => {
  const keyed = (provider: string, keyEnv: string) => agentCatalog(new Map(), {
    OWNBOT_AGENT_PROVIDER: provider, OWNBOT_AGENT_ENTRY: `/opt/ownbot/provider-runtime/${provider}`,
    OWNBOT_AGENT_ENV: "[]", OWNBOT_AGENT_KEY_ENV: keyEnv,
  }).get(provider)!;
  const codex = { ...keyed("codex", "OPENAI_API_KEY"), args: ["app-server"] };
  expect(agentLaunchArguments(codex, agentKeyEnvironment("OPENAI_API_KEY", "sk-fixture"))).toEqual([...CODEX_KEY_FLAGS, "app-server"]);
  expect(agentLaunchArguments(codex, {})).toEqual(["app-server"]);
  expect(CODEX_KEY_FLAGS).toContain('model_providers.ownbot_openai_key.env_key="OPENAI_API_KEY"');
  const claude = { ...keyed("claude", "ANTHROPIC_API_KEY"), args: ["--print"] };
  expect(agentLaunchArguments(claude, agentKeyEnvironment("ANTHROPIC_API_KEY", "sk-fixture"))).toEqual(["--print"]);
});

test("the built-in catalog keeps its own launch environment", () => {
  const catalog = new Map([["fixture", { command: "/bin/true", args: [] }]]);
  expect(agentCatalog(catalog, {})).toBe(catalog);
});

const token = "a".repeat(64);
const sign = (authority: SandboxAuthority) => createHmac("sha256", token).update(authorityPayload(authority)).digest("hex");

afterEach(() => vi.useRealTimers());

function start() {
  vi.useFakeTimers();
  const initial = {
    userId: crypto.randomUUID(), botId: crypto.randomUUID(), runId: crypto.randomUUID(),
    generation: 1, fence: 2, operationId: crypto.randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 1_000,
  };
  const checkAuthority = createAuthorityCheck({ token, botId: initial.botId, generation: initial.generation });
  expect(checkAuthority(initial, sign(initial))).toBe(true);
  const expire = vi.fn();
  const onAuthorized = vi.fn();
  const deadline = agentAuthorityDeadline(initial, { checkAuthority, onAuthorized }, expire);
  const next = (change?: Partial<SandboxAuthority>) => ({
    ...initial, operationId: crypto.randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 1_000, ...change,
  });
  return { initial, next, deadline, expire, onAuthorized };
}

test("a signed renewal extends the deadline and expiry is final", async () => {
  const { deadline, next, expire, onAuthorized } = start();
  await vi.advanceTimersByTimeAsync(500);
  const renewal = next();
  expect(deadline.renew(renewal, sign(renewal))).toBe(true);
  expect(onAuthorized).toHaveBeenCalledWith(renewal);
  await vi.advanceTimersByTimeAsync(999);
  expect(expire).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(expire).toHaveBeenCalledOnce();
  const afterExpiry = next();
  expect(deadline.renew(afterExpiry, sign(afterExpiry))).toBe(false);
  expect(onAuthorized).toHaveBeenCalledOnce();
  deadline.close();
});

test("foreign or invalid renewals leave the old deadline in effect", async () => {
  const { deadline, initial, next, expire, onAuthorized } = start();
  await vi.advanceTimersByTimeAsync(500);
  expect(deadline.renew(next(), "b".repeat(64))).toBe(false);
  for (const change of [
    { runId: crypto.randomUUID() }, { userId: crypto.randomUUID() }, { botId: crypto.randomUUID() },
    { generation: 2 }, { fence: 1 }, { fence: 3 }, { expiresAt: initial.expiresAt - 1 },
  ]) {
    const renewal = next(change);
    expect(deadline.renew(renewal, sign(renewal))).toBe(false);
  }
  expect(onAuthorized).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(499);
  expect(expire).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(expire).toHaveBeenCalledOnce();
  deadline.close();
});
