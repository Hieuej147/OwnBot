import { expect, test, vi } from "vitest";
import { CLI_HAND_OFF_DONE, CliSessionMissingError, type ProviderEvent, type ProviderProcess } from "@ownbot/adapter-kit";
import { PassThrough } from "node:stream";
import { AskUserArgsSchema, TOOL_CALL, TOOL_DESCRIBE, TOOL_SEARCH, defaultPolicy, type CliQuestionResult, type Policy } from "@ownbot/contracts";
import { cliPermissions } from "@ownbot/runner/executor/cli-permissions.ts";
import { createCliRuntime } from "@ownbot/runner/executor/cli-runtime.ts";
import { cliToolResult, type GovernedToolSet } from "@ownbot/runner/tools/governed.ts";
import { QuestionPending } from "@ownbot/runner/tools/builtin/ask-user.ts";
import { createActionGateway } from "@ownbot/runner/gateway/gateway.ts";
import { PROVIDER_SESSIONS } from "@ownbot/adapters";
import { memoryProviderProcess, recordingTools } from "./provider-fakes.ts";

import { fakeClaude } from "./fixtures/provider-fakes/claude.mjs";

const claude = PROVIDER_SESSIONS.claude!;

function fakeLaunch(log: Array<Record<string, unknown>>) {
  return async (args: string[]) => memoryProviderProcess((send) => fakeClaude(send, (entry: Record<string, unknown>) => log.push(entry), args));
}

test.each([
  { answer: { status: "answered", answers: [{ questionId: "q1", question: "Which colour?", answer: "Blue" }] }, reply: "You chose Blue." },
  { answer: { status: "skipped" }, reply: "No answer." },
  { answer: { status: "expired" }, reply: "No answer." },
] satisfies { answer: CliQuestionResult; reply: string }[])("fake Claude replies after ask_user returns $answer.status", async ({ answer, reply }) => {
  const runtime = createCliRuntime({ provider: "claude", start: claude });
  const askPrompt = "Ask me which colour";
  const ask = vi.fn(async () => answer);
  const approve = vi.fn();
  const launch = async (args: string[]) => memoryProviderProcess((send) =>
    fakeClaude(send, () => {}, args, { askQuestion: (text: string) => text.endsWith(askPrompt) }));
  const deltas: string[] = [];
  await runtime.run({
    threadId: "thread", runId: "run", messages: [{ id: "user", role: "user", text: askPrompt }],
    tools: { tools: [{
      name: "ask_user", description: "Ask a question", inputSchema: AskUserArgsSchema,
      async execute(input: unknown, { toolCallId }: { toolCallId: string }) {
        return new QuestionPending(toolCallId, { question: AskUserArgsSchema.parse(input).questions });
      },
    }] } as unknown as GovernedToolSet,
    cli: { launch, ask, approve, observe: vi.fn(), permission: vi.fn() },
  }, async (frame) => {
    if (frame.type === "TEXT_MESSAGE_CONTENT" && "delta" in frame) deltas.push(String(frame.delta));
  });
  expect(ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    prompt: { question: [{ id: "q1", question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] }] },
  }), expect.any(String), expect.any(AbortSignal));
  expect(approve).not.toHaveBeenCalled();
  expect(deltas.join("")).toBe(reply);
});

test("Claude delivers the entire sentence in one message before the MCP tool frame", async () => {
  const runtime = createCliRuntime({ provider: "claude", start: claude });
  const frames: Array<{ type: string; delta?: string; messageId?: string }> = [];
  let release!: () => void;
  const mcpRequested = new Promise<void>((resolve) => { release = resolve; });
  const execute = vi.fn(async () => ({ ok: true }));
  // Release the first text frame after the same buffered SDK input batch has reached the pipe.
  const launch = async (args: string[]) => memoryProviderProcess((send) => fakeClaude((message) => {
    send(message);
    if (message.type === "control_request") release();
  }, () => {}, args));
  await runtime.run({
    threadId: "thread", runId: "run", messages: [{ id: "user", role: "user", text: "inspect tool ordering" }],
    tools: { tools: [{
      name: "browser_snapshot", description: "Snapshot", execute,
      jsonSchema: { type: "object" },
    }], toolResult: cliToolResult } as unknown as GovernedToolSet,
    cli: { launch, newUserMessageIds: new Set(["user"]), observe: vi.fn(), permission: vi.fn(), ask: vi.fn(), approve: vi.fn() },
  }, async (frame) => {
    if (frame.type === "TEXT_MESSAGE_CONTENT") await mcpRequested;
    frames.push(frame);
  });
  expect(execute).toHaveBeenCalledTimes(1);
  const start = frames.findIndex(({ type }) => type === "TOOL_CALL_START");
  const text = frames.slice(0, start).filter(({ type }) => type === "TEXT_MESSAGE_CONTENT");
  expect(text.map(({ delta }) => delta).join("")).toBe("You said user: inspect tool ordering. The fill went through,");
  expect(new Set(text.map(({ messageId }) => messageId)).size).toBe(1);
  expect(frames[start - 1]?.type).toBe("TEXT_MESSAGE_END");
  expect(frames.slice(start).some(({ type }) => type === "TEXT_MESSAGE_CONTENT")).toBe(false);
});

test("Claude exposes both SDK MCP namespaces and sends browser calls through the tool handler", async () => {
  const log: Array<Record<string, unknown>> = [];
  const tools = recordingTools();
  const catalog = [TOOL_SEARCH, TOOL_DESCRIBE, TOOL_CALL];
  tools.list = [...tools.list, ...[...catalog, "browser_snapshot"].map((name) => ({ ...tools.list[0]!, name }))];
  const signal = new AbortController().signal;
  const session = await claude({ launch: fakeLaunch(log), tools, signal });
  const permissions: string[] = [];
  try {
    for await (const event of session.turn({ text: "inspect MCP namespaces", signal })) {
      if (event.type === "permission") {
        permissions.push(event.request.tool);
        await session.answerPermission(event.request.requestId, true);
      }
    }
  } finally {
    await session.close();
  }
  expect(log.filter((entry) => "server" in entry)).toEqual([
    { server: "ownbot", tools: ["get_current_time", ...catalog] },
    { server: "ownbot_browser", tools: ["browser_snapshot"] },
  ]);
  expect(log.filter((entry) => "alwaysLoad" in entry)).toEqual([
    { alwaysLoad: "ownbot", tools: catalog },
    { alwaysLoad: "ownbot_browser", tools: ["browser_snapshot"] },
  ]);
  expect(log).toContainEqual({ browserPermission: "allow", browserResult: false });
  expect(permissions).toEqual(["Bash"]);
  expect(tools.calls).toEqual([["get_current_time", {}], ["browser_snapshot", {}]]);
});

test.each([true, false])("a Claude turn streams, asks for Bash (allowed: %s) and calls an OwnBot tool", async (allowed) => {
  const log: Array<Record<string, unknown>> = [];
  const launch = fakeLaunch(log);
  const tools = recordingTools();
  const session = await claude({ launch, tools, instructions: "Be brief.", model: "sonnet", thinkingLevel: "high", signal: new AbortController().signal });
  const events: ProviderEvent[] = [];
  for await (const event of session.turn({ text: "hello", signal: new AbortController().signal })) {
    events.push(event);
    if (event.type === "permission") {
      expect(event.request).toMatchObject({ tool: "Bash", input: { command: "printf ok" } });
      await session.answerPermission(event.request.requestId, allowed);
    }
  }
  await session.close();

  expect(events[0]).toEqual({ type: "session", sessionId: "fake-claude-session" });
  expect(events).toContainEqual({ type: "reasoning", delta: "thinking about it" });
  const text = events.flatMap((event) => event.type === "text" ? [event.delta] : []).join("");
  expect(text).toBe(`You said hello. ${allowed ? "Ran it." : "Skipped it."}`);
  expect(events.at(-3)).toEqual({ type: "usage", usage: { model: "claude-fake", inputTokens: 20_011, outputTokens: 7, costUsd: 0.01 } });
  expect(events.at(-2)).toEqual({ type: "context_usage", usedTokens: 85, contextWindow: 100 });
  expect(events.at(-1)).toEqual({ type: "done" });
  expect(tools.calls).toEqual([["get_current_time", {}]]);

  const logged = log;
  expect(logged).toContainEqual({ permission: allowed ? "allow" : "deny" });
  expect(logged.find((entry) => "mcp" in entry)).toMatchObject({ mcp: { id: 7, result: { content: [{ type: "text", text: "12:00" }], isError: false } } });
  // Nothing the bot writes can grant it a tool: no settings file is read, and every tool asks.
  const argv = (logged[0] as { argv: string[] }).argv;
  expect(argv).toEqual(expect.arrayContaining(["--permission-prompt-tool", "stdio", "--model", "sonnet"]));
  expect(argv).toContain("--setting-sources=");
  expect(argv).toContain("--strict-mcp-config");
  // Without a display the CLI omits adaptive thinking text, and the chat showed an empty "Thought for…".
  expect(argv.join(" ")).toContain("--thinking adaptive --thinking-display summarized");
  expect(argv.join(" ")).not.toContain("--dangerously-skip-permissions");
});

test.each([
  ["commands set to never", "auto-run", { preferences: { ...defaultPolicy().preferences, sandboxCommands: "never" } }, ["run_command", "sandbox_commands"]],
  ["commands set to allow", "auto-run", { preferences: { ...defaultPolicy().preferences, sandboxCommands: "allow" } }, ["run_command", "default"]],
  ["a command boundary", "auto-run", { boundaries: { mode: "enforce", rules: [{ id: "blocked", label: "No ls", expression: 'command == "ls -la"' }] } }, ["run_command", "boundary"]],
  ["a read deny rule", "auto-run read", { personalRules: [{ id: "blocked", label: "No reads", botId: null, effect: "deny", match: { tools: ["read_file"] } }] }, ["read_file", "rule"]],
] satisfies [string, string, Partial<Policy>, [string, string]][])("Claude governs its auto-run step (%s)", async (_scenario, text, settings, [tool, source]) => {
  const log: Array<Record<string, unknown>> = [];
  const load = vi.fn(async () => defaultPolicy(settings));
  const append = vi.fn(async (_row: import("@ownbot/adapter-kit").AuditRecord) => ({ id: "audit" }));
  const gateway = createActionGateway({ policies: { load }, audit: { append }, mode: "always_allow" });
  const scope = { userId: "user", botId: "bot", threadId: "thread", runId: "run", initiator: "person" as const };
  const signal = new AbortController().signal;
  const access = cliPermissions({ provider: "claude", db: undefined!, scope, lease: undefined, gateway, push: async () => {}, signal });
  const session = await claude({ launch: fakeLaunch(log), tools: recordingTools(), signal });
  const events: ProviderEvent[] = [];
  try {
    for await (const event of session.turn({ text, signal })) {
      events.push(event);
      if (event.type === "permission") await session.answerPermission(event.request.requestId, (await access.permission(event.request)).allowed);
    }
  } finally {
    await session.close();
  }

  const allowed = source === "default";
  expect(log).toContainEqual({ hook: allowed ? "defer" : "deny" });
  expect(load).toHaveBeenCalledTimes(1);
  expect(events.filter(({ type }) => type === "permission")).toHaveLength(1);
  expect(append.mock.calls.filter(([row]) => row.eventType === "action.decided")
    .map(([row]) => [row.action, row.decision, row.decisionSource])).toEqual([[tool, allowed ? "allow" : "deny", source]]);
});

test.each(["PreToolUse", "canUseTool"] as const)("Claude gets the person's hand-off result through %s", async (path) => {
  const log: Array<Record<string, unknown>> = [];
  const signal = new AbortController().signal;
  const session = await claude({
    launch: fakeLaunch(log), tools: recordingTools(), signal,
  });
  const events: ProviderEvent[] = [];
  try {
    for await (const event of session.turn({ text: path === "PreToolUse" ? "auto-run" : "hello", signal })) {
      events.push(event);
      if (event.type === "permission") await session.answerPermission(event.request.requestId, false, CLI_HAND_OFF_DONE);
    }
  } finally {
    await session.close();
  }
  expect(log).toContainEqual(path === "PreToolUse" ? { hook: "deny" } : { permission: "deny" });
  expect(events.flatMap((event) => event.type === "text" ? [event.delta] : []).join("")).toContain(CLI_HAND_OFF_DONE);
  expect(events.some((event) => event.type === "tool-result" && !event.failed)).toBe(false);
});

test("Claude's PreToolUse governs a subagent's write separately from its parent Agent call", async () => {
  const log: Array<Record<string, unknown>> = [];
  const signal = new AbortController().signal;
  const push = vi.fn();
  const append = vi.fn(async (_row: import("@ownbot/adapter-kit").AuditRecord) => ({ id: "audit" }));
  const policy = defaultPolicy({ personalRules: [{ id: "deny", label: "Deny writes", botId: null, effect: "deny", match: { tools: ["write_file"] } }] });
  const gateway = createActionGateway({ policies: { load: async () => policy }, audit: { append }, mode: "always_allow" });
  const scope = { userId: "user", botId: "bot", threadId: "thread", runId: "run", initiator: "person" as const };
  const access = cliPermissions({ provider: "claude", db: undefined!, scope, lease: undefined, gateway, push, signal });
  const session = await claude({ launch: fakeLaunch(log), tools: recordingTools(), signal });
  try {
    for await (const event of session.turn({ text: "auto-run agent", signal })) {
      if (event.type === "permission") await session.answerPermission(event.request.requestId, (await access.permission(event.request)).allowed);
    }
  } finally {
    await session.close();
  }
  expect(log).toContainEqual({ hook: "defer" });
  expect(log).toContainEqual({ childHook: "deny" });
  expect(append.mock.calls.map(([row]) => [row.action, row.decision])).toEqual([["run_agent_tool", "allow"], ["write_file", "deny"]]);
  expect(push).toHaveBeenCalledTimes(3);
});

test.each([true, false])("Claude governs native web search once across both SDK callbacks (allows: %s)", async (allowed) => {
  const log: Array<Record<string, unknown>> = [];
  const signal = new AbortController().signal;
  const session = await claude({ launch: fakeLaunch(log), tools: recordingTools(), signal });
  const requests = [];
  try {
    for await (const event of session.turn({ text: "auto-run search", signal })) {
      if (event.type !== "permission") continue;
      requests.push(event.request);
      await session.answerPermission(event.request.requestId, allowed);
    }
  } finally { await session.close(); }
  expect(requests).toEqual([expect.objectContaining({ tool: "WebSearch", input: { query: "fixture search" } })]);
  expect(log).toContainEqual({ hook: allowed ? "defer" : "deny" });
  if (allowed) expect(log).toContainEqual({ webPermission: "allow" });
});

test("Claude hides native scheduler tools and refuses their invocation before asking", async () => {
  const log: Array<Record<string, unknown>> = [];
  const signal = new AbortController().signal;
  const session = await claude({ launch: fakeLaunch(log), tools: recordingTools(), signal });
  try {
    for await (const event of session.turn({ text: "auto-run schedule", signal })) {
      if (event.type === "permission") throw new Error("Native schedules must not be offered for approval.");
    }
  } finally { await session.close(); }
  expect(log[0]?.argv).toEqual(expect.arrayContaining(["--disallowedTools"]));
  expect(String(log[0]?.argv)).toContain("Skill(schedule)");
  expect(log).toContainEqual({ hook: "deny" });
});

test("a missing Claude session is reported so the runtime can start a new one", async () => {
  const log: Array<Record<string, unknown>> = [];
  const session = await claude({
    launch: fakeLaunch(log), tools: recordingTools(),
    sessionId: "missing-session", signal: new AbortController().signal,
  });
  const events: ProviderEvent[] = [];
  await expect((async () => {
    for await (const event of session.turn({ text: "again", signal: new AbortController().signal })) events.push(event);
  })()).rejects.toBeInstanceOf(CliSessionMissingError);
  // The runtime replaces a session only before anything but its id was shown, usage included.
  expect(events.filter((event) => event.type !== "session")).toEqual([]);
  expect((log[0] as { argv: string[] }).argv).toContain("--resume=missing-session");
  await session.close();
});

test("a Claude turn fails when the connection to its CLI is lost mid-turn", async () => {
  // The computer's stdio socket closes without an exit frame: stdout errors and the exit code is null.
  const launch = async (args: string[]) => {
    const stdout = new PassThrough();
    let lost!: (code: null) => void;
    const exited = new Promise<number | null>((resolve) => { lost = resolve; });
    const receive = fakeClaude((message: Record<string, unknown>) => { stdout.write(JSON.stringify(message) + "\n"); }, () => {}, args);
    const decoder = new TextDecoder();
    let input = "";
    return {
      stdout, stderr: new PassThrough(), exited,
      async write(data: string | Uint8Array) {
        input += typeof data === "string" ? data : decoder.decode(data, { stream: true });
        const lines = input.split("\n");
        input = lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) continue;
          const message = JSON.parse(line) as Record<string, unknown>;
          if (message.type === "user") { stdout.destroy(new Error("connection_lost")); lost(null); return; }
          receive(message);
        }
      },
      async end() { stdout.end(); },
      kill() { stdout.end(); },
    } satisfies ProviderProcess;
  };
  const session = await claude({ launch, tools: recordingTools(), signal: new AbortController().signal });
  try {
    await expect((async () => {
      for await (const event of session.turn({ text: "browse", signal: new AbortController().signal })) void event;
    })()).rejects.toThrow();
  } finally { await session.close(); }
});

test("a Claude TodoWrite list also becomes the plan", async () => {
  const signal = new AbortController().signal;
  const session = await claude({ launch: fakeLaunch([]), tools: recordingTools(), signal });
  const events: ProviderEvent[] = [];
  try {
    for await (const event of session.turn({ text: "auto-run todo", signal })) {
      events.push(event);
      if (event.type === "permission") await session.answerPermission(event.request.requestId, true);
    }
  } finally {
    await session.close();
  }
  expect(events.flatMap((event) => event.type === "plan" ? [event.plan] : [])).toEqual([
    { steps: [{ title: "Đọc ghi chú", status: "completed" }, { title: "Trả lời", status: "in_progress" }] },
  ]);
});
