import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import { EventType, type BaseEvent } from "@ag-ui/core";
import { CliSessionMissingError, type ActionPermit, type ProviderEvent } from "@ownbot/adapter-kit";
import { PROVIDER_SESSIONS } from "@ownbot/adapters";
import { createDb } from "@ownbot/db";
import { cliPermissions } from "@ownbot/runner/executor/cli-permissions.ts";
import { createCliRuntime } from "@ownbot/runner/executor/cli-runtime.ts";
import { ActionRefusedError } from "@ownbot/runner/gateway/gateway.ts";
import { fakeCodexAppServer } from "./fixtures/provider-fakes/codex.mjs";
import { testDatabaseUrl } from "./test-database.ts";
import { recordingTools } from "./provider-fakes.ts";

const codex = PROVIDER_SESSIONS.codex!;
function fakeLaunch(log: Array<Record<string, unknown>> = []) {
  return async (argv: string[]) => {
    log.push({ argv });
    const stdout = new PassThrough();
    const receive = fakeCodexAppServer((message) => stdout.write(JSON.stringify(message) + "\n"), (entry) => log.push(entry));
    return {
      stdout, stderr: new PassThrough(),
      async write(data: Uint8Array | string) { receive(JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8"))); },
      async end() { stdout.end(); },
      exited: Promise.resolve(0),
      kill() { stdout.end(); },
    };
  };
}

test.each([true, false])("a Codex turn asks for the command and the file change (allowed: %s) and calls an OwnBot tool", async (allowed) => {
  const logged: Array<Record<string, unknown>> = [];
  const tools = recordingTools();
  tools.list = [...tools.list, { ...tools.list[0]!, name: "request_takeover" }];
  const session = await codex({
    launch: fakeLaunch(logged), tools, instructions: "Be brief.", model: "gpt-fake",
    thinkingLevel: "none", signal: new AbortController().signal,
  });
  const events: ProviderEvent[] = [];
  for await (const event of session.turn({ text: "inspect dynamic tool namespaces", signal: new AbortController().signal })) {
    events.push(event);
    if (event.type === "permission") await session.answerPermission(event.request.requestId, allowed);
  }
  await session.close();

  expect(events[0]).toEqual({ type: "session", sessionId: expect.stringMatching(/^fake-codex-thread:[a-f0-9]{16}$/) });
  expect(events).toContainEqual({ type: "reasoning", delta: "planning" });
  const permissions = events.flatMap((event) => event.type === "permission" ? [[event.request.tool, event.request.input]] : []);
  expect(permissions).toEqual([
    ["Bash", { command: "printf ok", cwd: "/workspace" }],
    ["Edit", { file_path: "/workspace/notes.md", kind: { type: "add" }, diff: "" }],
  ]);
  const text = events.flatMap((event) => event.type === "text" ? [event.delta] : []).join("");
  expect(text).toBe(`You said inspect dynamic tool namespaces. ${allowed ? "Ran it." : "Skipped it."}`);
  expect(events.slice(-2)).toEqual([{ type: "usage", usage: { model: "gpt-fake", inputTokens: 5, outputTokens: 3, costUsd: null } }, { type: "done" }]);
  expect(events).toContainEqual({ type: "context_usage", usedTokens: 65, contextWindow: 100 });
  expect(events.filter((event) => event.type === "activity")).toEqual([]);
  expect(tools.calls).toEqual([["get_current_time", {}], ["request_takeover", {}]]);

  expect((logged[0] as { argv: string[] }).argv).toEqual(expect.arrayContaining(["-c", "analytics.enabled=false", "app-server"]));
  // Without a reasoning summary Codex streams no thinking to show.
  expect((logged[0] as { argv: string[] }).argv).toEqual(expect.arrayContaining(["-c", 'model_reasoning_summary="detailed"']));
  expect((logged[0] as { argv: string[] }).argv).toEqual(expect.arrayContaining(["features.hooks=false", "features.plugins=false", "features.apps=false"]));
  expect(logged.find((entry) => "start" in entry)).toMatchObject({ start: {
    model: "gpt-fake", approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: "danger-full-access", developerInstructions: "Be brief.",
    // Codex keeps no memory of its own on a normal turn: OwnBot's memory is the bot's.
    config: {
      "features.code_mode.direct_only_tool_namespaces": ["ownbot", "ownbot_browser"], "features.memories": false, "features.memory_tool": false },
    dynamicTools: [
      { type: "namespace", name: "ownbot", tools: [{ type: "function", name: "get_current_time" }] },
      { type: "namespace", name: "ownbot_browser", tools: [{ type: "function", name: "request_takeover" }] },
    ],
  } });
  const startConfig = (logged.find((entry) => "start" in entry)?.start as { config: Record<string, unknown> }).config;
  expect(startConfig).not.toHaveProperty("web_search");
  expect(startConfig).not.toHaveProperty(["features.web_search"]);
  expect(logged).toContainEqual({ turnSettings: { model: "gpt-fake", effort: "none" } });
  expect(logged.find((entry) => "command" in entry)).toMatchObject({
    command: allowed ? "accept" : "decline", change: allowed ? "accept" : "decline",
    tool: { contentItems: [{ type: "inputText", text: "12:00" }], success: true },
  });
  expect(logged.find((entry) => "browser" in entry)).toMatchObject({
    browser: { success: true },
    wrongNamespace: { error: { code: -32602 } },
  });
});

test("Codex streams self-run command and search activity without replaying the approval or OwnBot tools", async () => {
  const signal = new AbortController().signal;
  const session = await codex({ launch: fakeLaunch(), tools: recordingTools(), signal });
  const activity = [];
  try {
    for await (const event of session.turn({ signal, text: "activity" })) {
      if (event.type === "permission") await session.answerPermission(event.request.requestId, true);
      if (event.type === "activity") activity.push(event);
    }
  } finally {
    await session.close();
  }
  expect(activity).toMatchObject([
    { id: "self-run", tool: "Bash", input: { command: "ls /workspace" }, phase: "started" },
    { id: "self-run", phase: "completed", output: "notes.md" },
    { id: "search", tool: "webSearch", input: { query: "news" }, phase: "started" },
    { id: "search", phase: "completed" },
    { id: "silent", tool: "Edit", input: { paths: ["/workspace/local.md"] }, phase: "completed" },
    { id: "remote", tool: "lookup", input: { kind: "mcp", server: "external", rawInput: { name: "note" } }, phase: "started" },
    { id: "remote", phase: "failed", output: { message: "Unavailable" } },
  ]);
});

test("a saved Codex thread is not resumed once the bot's tools change, since resume keeps the old tools", async () => {
  const logged: Array<Record<string, unknown>> = [];
  const launch = fakeLaunch(logged);
  const first = await codex({ launch, tools: recordingTools(), signal: new AbortController().signal });
  let saved = "";
  for await (const event of first.turn({ text: "hello", signal: new AbortController().signal })) {
    if (event.type === "session") saved = event.sessionId;
    if (event.type === "permission") await first.answerPermission(event.request.requestId, false);
  }
  await first.close();
  const base = recordingTools();
  const more = { ...base, list: [...base.list, { name: "browser_navigate", description: "Open a page.", inputSchema: { type: "object" } }] };
  await expect(codex({ launch, tools: more, sessionId: saved, signal: new AbortController().signal }))
    .rejects.toBeInstanceOf(CliSessionMissingError);
  // A thread saved before tool fingerprints existed is replaced the same way.
  await expect(codex({ launch, tools: recordingTools(), sessionId: "fake-codex-thread", signal: new AbortController().signal }))
    .rejects.toBeInstanceOf(CliSessionMissingError);
  expect(logged.filter((entry) => "resume" in entry)).toEqual([]);
  // Refused before launch: a CLI killed after launch leaves the computer without a clean exit.
  expect(logged.filter((entry) => "argv" in entry)).toHaveLength(1);
});

test("a Codex thread is resumed by its saved id, and a missing one is reported", async () => {
  const logged: Array<Record<string, unknown>> = [];
  const launch = fakeLaunch(logged);
  const first = await codex({ launch, tools: recordingTools(), signal: new AbortController().signal });
  let saved = "";
  for await (const event of first.turn({ text: "hello", signal: new AbortController().signal })) {
    if (event.type === "session") saved = event.sessionId;
    if (event.type === "permission") await first.answerPermission(event.request.requestId, false);
  }
  await first.close();
  const resumed = await codex({ launch, tools: recordingTools(), sessionId: saved, signal: new AbortController().signal });
  await resumed.close();
  await expect(codex({ launch, tools: recordingTools(), sessionId: saved.replace("fake-codex-thread", "missing-thread"), signal: new AbortController().signal }))
    .rejects.toBeInstanceOf(CliSessionMissingError);
  expect(logged.filter((entry) => "resume" in entry)).toEqual([{ resume: "fake-codex-thread" }, { resume: "missing-thread" }]);
  expect(logged.filter((entry) => "resumeReviewer" in entry)).toEqual([{ resumeReviewer: "user" }, { resumeReviewer: "user" }]);
  const resumedConfigs = logged.filter((entry) => "resumeConfig" in entry);
  expect(resumedConfigs).toHaveLength(2);
  for (const { resumeConfig } of resumedConfigs) {
    expect(resumeConfig).not.toHaveProperty("web_search");
    expect(resumeConfig).not.toHaveProperty(["features.web_search"]);
  }
});

test("an internal Codex turn disables native web search", async () => {
  const logged: Array<Record<string, unknown>> = [];
  const tools = { ...recordingTools(), list: [] };
  const session = await codex({ launch: fakeLaunch(logged), tools, noTools: true, signal: new AbortController().signal });
  await session.close();
  expect(logged).toContainEqual({ start: expect.objectContaining({
    ephemeral: true,
    config: expect.objectContaining({
      web_search: "disabled",
      features: expect.objectContaining({ standalone_web_search: false }),
    }),
    dynamicTools: [],
  }) });
});

async function runCodex(allowed: boolean, observe?: (event: ProviderEvent) => void) {
  const frames: Array<BaseEvent & { messageId?: string; toolCallId?: string; toolCallName?: string; delta?: string }> = [];
  const push = async (frame: BaseEvent) => { frames.push(frame); };
  const handle = createDb(testDatabaseUrl());
  const scope = { userId: "user", botId: "bot", threadId: "thread", runId: "run", initiator: "person" as const };
  const cli = cliPermissions({
    provider: "codex",
    db: handle.db, scope, lease: undefined, push, signal: new AbortController().signal,
    gateway: {
      check: vi.fn(),
      async govern(_scope, action) {
        if (!allowed) throw new ActionRefusedError(action.tool, "rule", "audit", "Denied by test policy");
        return { status: "completed", auditId: "audit", result: await action.execute(action.args, {} as ActionPermit) };
      },
      redeem: vi.fn(), refuseUnknownTool: vi.fn(),
    },
  });
  try {
    await createCliRuntime({
      provider: "codex",
      async start(options) {
        const session = await codex(options);
        return {
          ...session,
          async *turn(input) {
            for await (const event of session.turn(input)) {
              observe?.(event);
              yield event;
            }
          },
        };
      },
    }).run({ ...scope, messages: [{ id: "u", role: "user", text: "hello" }], cli: { ...cli, launch: fakeLaunch() } }, push);
    expect(frames.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    return frames;
  } finally {
    await handle.close();
  }
}

test.each([true, false])("native Codex calls publish one result per tool (allowed: %s)", async (allowed) => {
  const frames = await runCodex(allowed);
  const calls = frames.filter(({ type }) => type === EventType.TOOL_CALL_START);
  expect(calls.map(({ toolCallName }) => toolCallName)).toEqual(["run_command", "write_file"]);
  const results = frames.filter(({ type }) => type === EventType.TOOL_CALL_RESULT);
  expect(results.map(({ toolCallId }) => toolCallId)).toEqual(calls.map(({ toolCallId }) => toolCallId));
  if (allowed) expect(results[0]).toMatchObject({ content: "ok" });
  else for (const result of results) expect(result).toMatchObject({ metadata: { ownbot: { error: "refused" } } });
});

test("the runner ends Codex text before native tools and starts a fresh message afterward", async () => {
  const frames = await runCodex(true);
  const intro = frames.find(({ delta }) => delta?.includes("You said"))!;
  const outro = frames.find(({ type, delta }) => type === EventType.TEXT_MESSAGE_CONTENT && delta === "Ran ")!;
  const firstCall = frames.findIndex(({ type }) => type === EventType.TOOL_CALL_START);
  const lastCall = frames.lastIndexOf(frames.filter(({ type }) => type === EventType.TOOL_CALL_END).at(-1)!);
  expect(frames.slice(0, firstCall)).toContainEqual(expect.objectContaining({ type: EventType.TEXT_MESSAGE_END, messageId: intro.messageId }));
  expect(outro.messageId).not.toBe(intro.messageId);
  expect(frames.slice(lastCall + 1, frames.indexOf(outro))).toContainEqual(expect.objectContaining({ type: EventType.TEXT_MESSAGE_START, messageId: outro.messageId }));
});

test("Codex reasoning timing includes time before the first delta", async () => {
  let now = 1_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const frames = await runCodex(true, (event) => {
      if (event.type === "reasoning") now = 11_200;
      if (event.type === "reasoning-end") now = 11_600;
      if (event.type === "text") now = 15_000;
    });
    const start = frames.find(({ type }) => type === EventType.REASONING_START);
    const end = frames.find(({ type }) => type === EventType.REASONING_END);
    expect(start?.timestamp).toBe(1_000);
    expect(end?.timestamp).toBe(11_600);
  } finally {
    clock.mockRestore();
  }
});

test("Codex plan updates of the running turn become whole plans", async () => {
  const signal = new AbortController().signal;
  const session = await codex({ launch: fakeLaunch(), tools: recordingTools(), signal });
  const plans = [];
  try {
    for await (const event of session.turn({ signal, text: "plan" })) if (event.type === "plan") plans.push(event.plan);
  } finally {
    await session.close();
  }
  expect(plans).toEqual([
    { steps: [{ title: "Thu thập số liệu", status: "in_progress" }, { title: "Viết báo cáo", status: "pending" }] },
    { steps: [{ title: "Thu thập số liệu", status: "completed" }, { title: "Viết báo cáo", status: "completed" }] },
  ]);
});
