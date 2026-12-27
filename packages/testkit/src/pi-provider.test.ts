import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { CliSessionMissingError, type ProviderEvent } from "@ownbot/adapter-kit";
import { PROVIDER_SESSIONS, createProviderMcpBridge } from "@ownbot/adapters";
import { openMcpRelay } from "../../../apps/agent-computer/src/mcp-relay.ts";
import { fakeProviderCli, localLaunch, memoryProviderProcess, recordingTools } from "./provider-fakes.ts";

test("Pi loads only the explicit extensions and refuses project trust", async () => {
  const signal = new AbortController().signal;
  let args: string[] = [];
  const session = await PROVIDER_SESSIONS.pi!({
    launch: async (launchArgs) => {
      args = launchArgs;
      return memoryProviderProcess(() => () => {});
    },
    tools: recordingTools(), signal,
  });
  try {
    expect(args).toEqual(expect.arrayContaining(["--no-extensions", "--no-approve", "builtin:mcp"]));
  } finally {
    await session.close();
  }
});

test.each(["pi", "inception", "deepseek", "openrouter"] as const)("%s in OwnBot-only mode exposes the governed MCP tools", async (provider) => {
  const signal = new AbortController().signal;
  const launch = vi.fn(async () => memoryProviderProcess(() => () => {}));
  const session = await PROVIDER_SESSIONS[provider]!({
    launch, signal, tools: recordingTools(), nativeTools: "ownbot_only",
  });
  try {
    expect(launch).toHaveBeenCalledExactlyOnceWith([
      "--mode", "rpc", "--no-extensions", "--no-approve", "--extension", expect.stringMatching(/pi-extension\.ts$/),
      "--extension", "builtin:mcp", "--session-dir", "/opt/ownbot/provider-home/.pi/ownbot-sessions", "--tools", "mcp__ownbot__*,mcp__ownbot_browser__*",
    ], signal, { relay: true });
  } finally {
    await session.close();
  }
});

const logFile = () => join(mkdtempSync(join(tmpdir(), "ownbot-pi-")), "log.jsonl");
const entries = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);

async function relayed() {
  const tools = recordingTools();
  const bridge = await createProviderMcpBridge({ signal: new AbortController().signal, tools: tools.list.map((tool) => ({ ...tool, inputSchema: { ...tool.inputSchema, type: "object" as const } })), call: tools.call });
  return {
    tools,
    relay: { open: openMcpRelay, handler: (request: Request) => {
      request.headers.set("authorization", `Bearer ${bridge.token}`);
      return bridge.request(request);
    } },
  };
}

async function turn(session: Awaited<ReturnType<NonNullable<typeof PROVIDER_SESSIONS.pi>>>, text: string, allowed: boolean) {
  const events: ProviderEvent[] = [];
  for await (const event of session.turn({ text, signal: new AbortController().signal })) {
    events.push(event);
    if (event.type === "permission") await session.answerPermission(event.request.requestId, allowed);
  }
  return events;
}

test("Pi counts cache reads and writes in prompt usage and preserves provider cost", async () => {
  const signal = new AbortController().signal;
  const session = await PROVIDER_SESSIONS.pi!({
    launch: async () => memoryProviderProcess((send) => (message) => {
      const respond = (data: object) => send({ id: message.id, type: "response", command: message.type, success: true, data });
      if (message.type === "prompt") {
        respond({ disposition: "started" });
        send({ type: "message_end", message: { role: "assistant", usage: { input: 6, output: 3, cacheRead: 20, cacheWrite: 4, cost: { total: 0.01 } } } });
        send({ type: "agent_settled", aborted: false });
      } else if (message.type === "get_state") {
        respond({ sessionFile: "/sessions/session.jsonl" });
      } else if (message.type === "get_session_stats") {
        respond({});
      }
    }),
    tools: recordingTools(), noTools: true, signal,
  });
  try {
    expect(await turn(session, "hello", true)).toContainEqual({
      type: "usage", usage: { model: "pi", inputTokens: 30, outputTokens: 3, costUsd: 0.01 },
    });
  } finally {
    await session.close();
  }
});

test.each([true, false])("a Pi turn asks for the command through the extension's confirm (allowed: %s) and reaches OwnBot's tools", async (allowed) => {
  const log = logFile();
  const { tools, relay } = await relayed();
  const session = await PROVIDER_SESSIONS.pi!({
    launch: localLaunch(fakeProviderCli("pi"), log, relay), tools, instructions: "Be brief.",
    model: "anthropic/claude-test", thinkingLevel: "none", signal: new AbortController().signal,
  });
  const events = await turn(session, "hello", allowed);
  await session.close();

  expect(events).toContainEqual({ type: "reasoning", delta: "considering" });
  expect(events.flatMap((event) => event.type === "permission" ? [[event.request.tool, event.request.input]] : [])).toEqual([["Bash", { command: "printf ok" }]]);
  expect(events.flatMap((event) => event.type === "text" ? [event.delta] : []).join("")).toBe(`You said hello. ${allowed ? "Ran it." : "Skipped it."}`);
  expect(events.slice(-4)).toEqual([
    { type: "session", sessionId: "2026-11-21T00-00-00:000Z_fake-session" },
    { type: "usage", usage: { model: "anthropic/claude-test", inputTokens: 6, outputTokens: 3, costUsd: 0.01 } },
    { type: "context_usage", usedTokens: 55, contextWindow: 100 },
    { type: "done" },
  ]);
  expect(tools.calls).toEqual([["get_current_time", {}]]);
  const logged = entries(log);
  expect(logged[0]).toEqual({
    argv: ["--mode", "rpc", "--no-extensions", "--no-approve", "--extension", "/opt/ownbot/apps/agent-computer/src/pi-extension.ts", "--extension", "builtin:mcp", "--session-dir", "/opt/ownbot/provider-home/.pi/ownbot-sessions", "--model", "anthropic/claude-test", "--thinking", "off", "--append-system-prompt", "Be brief."],
    mcp: true,
  });
  expect(logged.find((entry) => "confirm" in entry)).toMatchObject({
    // A dialog other than OwnBot's permission confirm is cancelled.
    select: { type: "extension_ui_response", cancelled: true },
    confirm: { type: "extension_ui_response", confirmed: allowed },
    tool: { status: 200, result: { content: [{ type: "text", text: "12:00" }], isError: false } },
  });
});

test("a Pi session is loaded from its file, one that is gone is reported, and a key-only provider names its models", async () => {
  const log = logFile();
  const { tools, relay } = await relayed();
  const launch = localLaunch(fakeProviderCli("pi"), log, relay);
  const loaded = await PROVIDER_SESSIONS.deepseek!({ launch, tools, model: "deepseek-chat", thinkingLevel: "none", sessionId: "old:session", signal: new AbortController().signal });
  const events = await turn(loaded, "again", true);
  await loaded.close();
  expect(events).toContainEqual({ type: "session", sessionId: "old:session" });
  await expect(PROVIDER_SESSIONS.pi!({ launch, tools, sessionId: "missing", signal: new AbortController().signal })).rejects.toBeInstanceOf(CliSessionMissingError);
  // An id that could leave the session folder is never loaded.
  await expect(PROVIDER_SESSIONS.pi!({ launch, tools, sessionId: "../../etc/passwd", signal: new AbortController().signal })).rejects.toBeInstanceOf(CliSessionMissingError);
  const logged = entries(log);
  expect((logged[0] as { argv: string[] }).argv).toContain("deepseek/deepseek-chat");
  expect(logged.filter((entry) => "switch_session" in entry || "model" in entry || "effort" in entry)).toEqual([
    { switch_session: "/opt/ownbot/provider-home/.pi/ownbot-sessions/old.session.jsonl" },
    { model: ["deepseek", "deepseek-chat"] },
    { effort: "off" },
    { switch_session: "/opt/ownbot/provider-home/.pi/ownbot-sessions/missing.jsonl" },
  ]);
});
