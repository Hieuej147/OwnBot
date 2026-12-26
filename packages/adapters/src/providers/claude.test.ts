import { query } from "@anthropic-ai/claude-agent-sdk";
import { AgentStdioError, CLAUDE_QUESTION_TOOL, CLAUDE_SKILLS_PATH, type ProviderStart } from "@ownbot/adapter-kit";
import { expect, test, vi } from "vitest";
import { claudeSession } from "./claude.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: vi.fn(() => ({ async *[Symbol.asyncIterator]() {} })),
}));

test("Claude emits rich tool argument chunks with the tool use id", async () => {
  const signal = new AbortController().signal;
  vi.mocked(query).mockImplementationOnce(() => (async function* () {
    for (const event of [
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "use-1", name: "mcp__ownbot__ui_show", input: {} } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"template":"stats"' } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '}' } },
      { type: "content_block_stop", index: 2 },
    ]) yield { type: "stream_event", parent_tool_use_id: null, event } as SDKMessage;
  })() as ReturnType<typeof query>);
  const session = await claudeSession({
    launch: vi.fn(), tools: { list: [{ name: "ui_show", description: "", inputSchema: {} }],
      call: vi.fn(), mcp: { token: "unused", request: vi.fn() } }, signal,
  });
  try {
    const frames = [];
    for await (const event of session.turn({ text: "Show stats", signal })) frames.push(event);
    expect(frames).toMatchObject([
      { type: "tool-arguments", callKey: "use-1", tool: "ui_show", delta: "" },
      { type: "tool-arguments", callKey: "use-1", tool: "ui_show", delta: '{"template":"stats"' },
      { type: "tool-arguments", callKey: "use-1", tool: "ui_show", delta: "}" },
    ]);
  } finally {
    await session.close();
  }
});

const cases = [
  { scenario: "enabled skills", pluginSkillSlugs: ["change-review", "compare-sources"], noTools: false, expected: ["ownbot:change-review", "ownbot:compare-sources"] },
  { scenario: "no enabled skills", pluginSkillSlugs: [], noTools: false, expected: [] },
  { scenario: "no supplied skill catalog", pluginSkillSlugs: undefined, noTools: false, expected: [] },
  { scenario: "tools disabled", pluginSkillSlugs: ["change-review"], noTools: true, expected: [] },
] satisfies Array<Pick<ProviderStart, "pluginSkillSlugs" | "noTools"> & { scenario: string; expected: string[] }>;

test.each(cases)("Claude supplies an explicit SDK skill allowlist with $scenario", async ({ pluginSkillSlugs, noTools, expected }) => {
  const signal = new AbortController().signal;
  const session = await claudeSession({
    launch: vi.fn(), tools: { list: [], call: vi.fn(), mcp: { token: "unused", request: vi.fn() } },
    pluginSkillSlugs, noTools, signal,
  });
  try {
    await session.turn({ text: "hello", signal })[Symbol.asyncIterator]().next();
  } finally {
    await session.close();
  }
  const options = vi.mocked(query).mock.lastCall?.[0].options;
  expect(options?.skills).toEqual(expected);
  expect(options?.plugins).toEqual(expected.length ? [{ type: "local", path: CLAUDE_SKILLS_PATH }] : undefined);
  if (noTools) expect(options?.tools).toEqual([]);
  else expect(options?.hooks?.PreToolUse).toHaveLength(1);
});

const withoutTools: ProviderStart["tools"] = { list: [], call: vi.fn(), mcp: { token: "unused", request: vi.fn() } };

test("shared Claude keeps the governed MCP server with native tools and resume disabled", async () => {
  const signal = new AbortController().signal;
  const session = await claudeSession({
    launch: vi.fn(), tools: withoutTools, signal, hostShared: true,
    sessionId: "private", pluginSkillSlugs: ["change-review"],
  });
  try {
    for await (const _event of session.turn({ text: "Hello", signal })) { /* drained */ }
    const options = vi.mocked(query).mock.lastCall?.[0].options;
    expect(options).toMatchObject({ tools: [], persistSession: false, settingSources: [], strictMcpConfig: true,
      skills: [], mcpServers: { ownbot: { type: "sdk" } },
    });
    expect(options?.resume).toBeUndefined();
    expect(options?.plugins).toBeUndefined();
  } finally {
    await session.close();
  }
});

test("Claude OwnBot-only mode preserves the MCP bridge and question interrupt", async () => {
  const signal = new AbortController().signal;
  const session = await claudeSession({ launch: vi.fn(), tools: withoutTools, signal, nativeTools: "ownbot_only" });
  try {
    for await (const _event of session.turn({ text: "Hello", signal })) { /* Drain the turn. */ }
    expect(vi.mocked(query).mock.lastCall?.[0].options).toMatchObject({
      tools: [CLAUDE_QUESTION_TOOL], skills: [], mcpServers: { ownbot: { type: "sdk" } },
      hooks: { PreToolUse: [expect.objectContaining({ hooks: [expect.any(Function)] })] },
    });
  } finally {
    await session.close();
  }
});

test("Claude accepts retry notices for the main turn and omits invalid counts", async () => {
  const signal = new AbortController().signal;
  const notice = { type: "system", subtype: "api_retry", attempt: 2, max_retries: 3, retry_delay_ms: 100, error_status: 429 };
  vi.mocked(query).mockImplementationOnce(() => (async function* () {
    yield { ...notice, parent_tool_use_id: "child" };
    yield notice;
    yield { ...notice, attempt: "3", max_retries: -1, error_status: {} };
  })() as unknown as ReturnType<typeof query>);
  const session = await claudeSession({ launch: vi.fn(), tools: withoutTools, signal });
  const events = [];
  for await (const event of session.turn({ text: "Hello", signal })) events.push(event);
  expect(events).toEqual([{ type: "retrying", attempt: 2, maxAttempts: 3 }, { type: "retrying" }]);
  await session.close();
});

test("Claude carries the main assistant's typed error through the failed result", async () => {
  const signal = new AbortController().signal;
  vi.mocked(query).mockImplementationOnce(() => Object.assign((async function* () {
    yield { type: "assistant", parent_tool_use_id: null, error: "rate_limit", message: { id: "main", model: "claude", content: [] } };
    yield { type: "result", subtype: "error_during_execution", errors: ["Provider stopped"], usage: {} };
  })(), { getContextUsage: async () => undefined }) as unknown as ReturnType<typeof query>);
  const session = await claudeSession({ launch: vi.fn(), tools: withoutTools, signal });
  const run = async () => { for await (const _event of session.turn({ text: "Hello", signal })) { /* Drain the turn. */ } };
  await expect(run()).rejects.toMatchObject({ cause: "rateLimit" });
  await session.close();
});

test("Claude retains the sandbox connection error when the SDK wraps it", async () => {
  const signal = new AbortController().signal;
  const failure = new AgentStdioError("connection_lost");
  vi.mocked(query).mockImplementationOnce(({ options }) => (async function* () {
    const spawn = options?.spawnClaudeCodeProcess;
    if (!spawn) throw new Error("Expected a custom process");
    const process = spawn({ command: "claude", args: [], env: {}, signal });
    await new Promise<void>((resolve) => { process.on("exit", () => resolve()); });
    throw new Error("SDK process exited with code 1");
  })() as unknown as ReturnType<typeof query>);
  const session = await claudeSession({
    tools: withoutTools, signal,
    launch: async () => ({
      stdout: (async function* () { throw failure; })(),
      stderr: (async function* () {})(),
      exited: Promise.resolve(null), write: vi.fn(), end: vi.fn(), kill: vi.fn(),
    }),
  });
  await expect(session.turn({ text: "Hello", signal })[Symbol.asyncIterator]().next()).rejects.toBe(failure);
  await session.close();
});
