import { spawnSync } from "node:child_process";
import { afterEach, expect, test } from "vitest";
import ownbot, { PERMISSION_TITLE, literalKey } from "./pi-extension.ts";

const SLOT = Symbol.for("ownbot.pi.settings");
afterEach(() => { delete (globalThis as unknown as Record<symbol, unknown>)[SLOT]; });

function fakePi() {
  const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
  const servers: Array<[string, unknown]> = [];
  const providers: Array<[string, unknown]> = [];
  return {
    handlers, servers, providers,
    registerMcpServer: (name: string, config: unknown) => servers.push([name, config]),
    registerProvider: (name: string, config: unknown) => providers.push([name, config]),
    on: (name: string, handler: (event: unknown, ctx?: unknown) => unknown) => handlers.set(name, handler),
  };
}

test("the extension adds OwnBot's MCP server and the key provider, then removes their variables", () => {
  Object.assign(process.env, { OWNBOT_MCP_URL: "http://127.0.0.1:9/mcp", OWNBOT_MCP_TOKEN: "relay-token", OWNBOT_PI_PROVIDER: "deepseek", OWNBOT_PI_KEY: "!sk-$x" });
  const pi = fakePi();
  ownbot(pi);
  expect(pi.servers).toEqual([
    ["ownbot", { url: "http://127.0.0.1:9/mcp/ownbot", headers: { Authorization: "Bearer relay-token" }, exposure: "direct" }],
    ["ownbot_browser", { url: "http://127.0.0.1:9/mcp/ownbot_browser", headers: { Authorization: "Bearer relay-token" }, exposure: "direct" }],
  ]);
  expect(pi.providers).toEqual([["deepseek", { apiKey: "$!sk-$$x" }]]);
  for (const name of ["OWNBOT_MCP_URL", "OWNBOT_MCP_TOKEN", "OWNBOT_PI_PROVIDER", "OWNBOT_PI_KEY"]) expect(process.env[name]).toBeUndefined();
  // Pi runs the extension again on a session switch: the settings stay.
  const again = fakePi();
  ownbot(again);
  expect(again.servers).toHaveLength(2);
  expect(literalKey("plain")).toBe("plain");
});

test("each tool but OwnBot's own is asked for, and blocked unless confirmed", async () => {
  const pi = fakePi();
  ownbot(pi);
  const asked: Array<[string, string]> = [];
  const ctx = (answer: boolean, hasUI = true) => ({ hasUI, ui: { confirm: async (title: string, message: string) => { asked.push([title, message]); return answer; } } });
  const toolCall = pi.handlers.get("tool_call")!;
  expect(await toolCall({ toolName: "mcp__ownbot__send_message", input: {} }, ctx(false))).toBeUndefined();
  expect(await toolCall({ toolName: "mcp__ownbot_browser__browser_snapshot", input: {} }, ctx(false))).toBeUndefined();
  expect(await toolCall({ toolName: "bash", input: { command: "ls" } }, ctx(true))).toBeUndefined();
  expect(await toolCall({ toolName: "write", input: { path: "a.txt" } }, ctx(false))).toEqual({ block: true, reason: "write was not approved" });
  expect(await toolCall({ toolName: "bash", input: { command: "ls" } }, ctx(true, false))).toEqual({ block: true, reason: "bash was not approved" });
  expect(asked).toEqual([
    [PERMISSION_TITLE, JSON.stringify({ tool: "bash", input: { command: "ls" } })],
    [PERMISSION_TITLE, JSON.stringify({ tool: "write", input: { path: "a.txt" } })],
  ]);
  expect(pi.handlers.has("project_trust")).toBe(false);
});

test("Pi forwards approved Bash input to the wrapper as one literal argument", async () => {
  const pi = fakePi();
  ownbot(pi);
  const toolCall = pi.handlers.get("tool_call")!;
  const command = "printf '%s' \"$(pwd)\"\n# second line";
  const event = { toolName: "bash", input: { command, timeout: 10 } };
  const ctx = { hasUI: true, ui: { confirm: async () => true } };
  expect(await toolCall(event, ctx)).toBeUndefined();
  expect(event.input.timeout).toBe(10);
  expect(event.input.command).toMatch(/^exec \/opt\/ownbot\/bin\/jailed-bash -c /);
  // Inspect the argv seen by a stand-in for the wrapper, using the same outer-shell quoting.
  const script = event.input.command.replace("/opt/ownbot/bin/jailed-bash", "/usr/bin/printf '%s\\n'");
  const result = spawnSync("/bin/bash", ["-c", script], { encoding: "utf8", env: {} });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe(`-c\n${command}\n`);
});

test("a denied Bash tool call retains its original input", async () => {
  const pi = fakePi();
  ownbot(pi);
  const event = { toolName: "bash", input: { command: "ls" } };
  expect(await pi.handlers.get("tool_call")!(event, { hasUI: false })).toMatchObject({ block: true });
  expect(event.input.command).toBe("ls");
});

test("an approved Bash tool call still requires a string command", async () => {
  const pi = fakePi();
  ownbot(pi);
  const ctx = { hasUI: true, ui: { confirm: async () => true } };
  expect(await pi.handlers.get("tool_call")!({ toolName: "bash", input: {} }, ctx)).toEqual({
    block: true, reason: "Invalid Bash command",
  });
});
