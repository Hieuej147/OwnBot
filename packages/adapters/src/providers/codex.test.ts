import { AgentStdioError, type ProviderEvent, type ProviderStart, type ProviderTools } from "@ownbot/adapter-kit";
import { expect, test, vi } from "vitest";
import { codexSession } from "./codex.ts";
import { eventQueue } from "./queue.ts";

async function openCodex(turnFrames: (send: (frame: object) => void) => void, tools: ProviderTools["list"] = [], nativeTools?: ProviderStart["nativeTools"], onToolStart?: ProviderTools["onToolStart"]) {
  const stdout = eventQueue<Uint8Array>();
  const send = (frame: object) => stdout.push(Buffer.from(`${JSON.stringify(frame)}\n`));
  const signal = new AbortController().signal;
  const sent: Array<{ id?: unknown; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown }> = [];
  const call = vi.fn<ProviderTools["call"]>(async () => ({ text: "Done", error: false }));
  const session = await codexSession({
    signal, ...(nativeTools ? { nativeTools } : {}),
    tools: { list: tools, call, ...(onToolStart ? { onToolStart } : {}), mcp: { token: "unused", request: vi.fn() } },
    launch: async () => ({
      stdout: stdout.drain(),
      stderr: (async function* () {})(),
      exited: Promise.resolve(null),
      end: async () => { stdout.close(); },
      kill: () => stdout.close(),
      async write(data) {
        const frame = JSON.parse(data.toString());
        sent.push(frame);
        const { id, method } = frame;
        if (method === undefined) {
          send({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } });
          return;
        }
        if (id === undefined) return;
        if (method === "thread/start") send({ id, result: { thread: { id: "thread" } } });
        else if (method === "turn/start") {
          send({ id, result: { turn: { id: "turn" } } });
          send({ method: "turn/started", params: { threadId: "thread", turn: { id: "turn" } } });
          turnFrames(send);
        } else send({ id, result: {} });
      },
    }),
  });
  const events: ProviderEvent[] = [];
  const run = async () => {
    try {
      for await (const event of session.turn({ text: "Hello", signal })) events.push(event);
    } finally {
      await session.close();
    }
  };
  return { run, events, stdout, sent, call };
}

test("Codex retries only the running turn and tolerates missing or malformed fields", async () => {
  const { run, events } = await openCodex((send) => {
    const notify = (params: object) => send({ method: "error", params });
    notify({ threadId: "another", turnId: "turn", willRetry: true });
    notify({ threadId: "thread", turnId: "another", willRetry: true });
    notify({ threadId: "thread", willRetry: true });
    notify({ threadId: "thread", turnId: "turn", willRetry: "true" });
    notify({ threadId: "thread", turnId: "turn", willRetry: true, error: { codexErrorInfo: 7 } });
    send({ method: "item/agentMessage/delta", params: { threadId: "thread", turnId: "turn", delta: "Hello back" } });
    send({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } });
  });
  await run();
  expect(events.slice(1)).toEqual([{ type: "retrying" }, { type: "text", delta: "Hello back" }, { type: "done" }]);
});

test("Codex dispatches a dynamic tool after earlier text deltas reach the consumer", async () => {
  const scope = { threadId: "thread", turnId: "turn" };
  const { run, events, call } = await openCodex((send) => {
    send({ method: "item/agentMessage/delta", params: { ...scope, itemId: "answer", delta: "I will " } });
    send({ id: "call-1", method: "item/tool/call", params: { ...scope, namespace: "ownbot", tool: "remember", arguments: {} } });
    send({ method: "item/agentMessage/delta", params: { ...scope, itemId: "answer", delta: "continue." } });
    send({ method: "item/completed", params: { ...scope, item: { type: "agentMessage", id: "answer" } } });
  }, [{ name: "remember", description: "Remember", inputSchema: { type: "object" } }]);
  let seen: ProviderEvent[] = [];
  call.mockImplementationOnce(async () => {
    seen = events.slice(1);
    return { text: "Done", error: false };
  });
  await run();
  expect(seen).toEqual([{ type: "text", itemId: "answer", delta: "I will " }]);
  expect(events.slice(2)).toEqual([
    { type: "text", itemId: "answer", delta: "continue." },
    { type: "text-end", itemId: "answer" },
    { type: "done" },
  ]);
});

test.each([
  ["usageLimitExceeded", "limit", false],
  ["rateLimitExceeded", "rateLimit", true],
  ["unauthorized", "signIn", false],
  ["modelNotFound", "model", true],
  [{ responseStreamDisconnected: { httpStatusCode: 503 } }, "unavailable", false],
] as const)("Codex keeps a typed %j failure from completion or the final notice", async (codexErrorInfo, cause, fromNotice) => {
  const error = { codexErrorInfo, message: "Provider error detail" };
  const { run, events } = await openCodex((send) => {
    if (fromNotice) send({ method: "error", params: { threadId: "thread", turnId: "turn", willRetry: false, error } });
    send({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "failed", error: fromNotice ? null : error } } });
  });
  await expect(run()).rejects.toMatchObject({ cause, message: error.message });
  expect(events.map(({ type }) => type)).toEqual(["session"]);
});

test("Codex preserves a disconnected stdio stream during its turn", async () => {
  const failure = new AgentStdioError("connection_lost");
  const { run, stdout } = await openCodex(() => stdout.fail(failure));
  await expect(run()).rejects.toBe(failure);
});

test("Codex gets connector tools without its reserved mcp__ prefix, and a call reaches the original tool", async () => {
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object" as const } });
  const { run, sent, call } = await openCodex((send) => send({ id: "call-1", method: "item/tool/call",
    params: { threadId: "thread", turnId: "turn", namespace: "ownbot", tool: "mcp_docs__search", arguments: { q: "tea" } } }),
  [tool("remember"), tool("mcp__docs__search")]);
  await run();
  const started = sent.find(({ method }) => method === "thread/start");
  expect(started?.params?.dynamicTools).toMatchObject([{ name: "ownbot", tools: [{ name: "remember" }, { name: "mcp_docs__search" }] }]);
  expect(call).toHaveBeenCalledExactlyOnceWith("mcp__docs__search", { q: "tea" });
  expect(sent.find(({ id, method }) => id === "call-1" && !method)?.result).toMatchObject({ success: true });
});

test("Codex preserves the MCP server in native tool activity", async () => {
  const { run, events } = await openCodex((send) => {
    const scope = { threadId: "thread", turnId: "turn" };
    const item = { type: "mcpToolCall", id: "search", server: "docs", tool: "search", arguments: { query: "sample" } };
    send({ method: "item/started", params: { ...scope, item } });
    send({ method: "item/completed", params: { ...scope, item: { ...item, result: "Found it." } } });
    send({ method: "turn/completed", params: { ...scope, turn: { id: "turn", status: "completed" } } });
  });
  await run();
  expect(events.filter((event) => event.type === "activity")).toMatchObject([
    { phase: "started", tool: "search", input: { kind: "mcp", server: "docs", rawInput: { query: "sample" } } },
    { phase: "completed", tool: "search", output: "Found it." },
  ]);
});

test("Codex native-off mode retains OwnBot tools and refuses native approvals", async () => {
  const tool = { name: "remember", description: "remember", inputSchema: { type: "object" as const } };
  const { run, sent, events } = await openCodex((send) => {
    send({ id: "shell-1", method: "item/commandExecution/requestApproval", params: { threadId: "thread", turnId: "turn", itemId: "c1", command: "pwd" } });
    send({ id: "patch-1", method: "item/fileChange/requestApproval", params: { threadId: "thread", turnId: "turn", itemId: "p1" } });
  }, [tool], "ownbot_only");
  await run();
  const started = sent.find(({ method }) => method === "thread/start")?.params;
  expect(started).toMatchObject({ ephemeral: true, sandbox: "read-only", approvalPolicy: "never",
    dynamicTools: [{ name: "ownbot", tools: [{ name: "remember" }] }],
    config: { web_search: "disabled", agents: { enabled: false }, tool_output_token_limit: 100_000, "features.code_mode.direct_only_tool_namespaces": expect.arrayContaining(["ownbot"]),
      features: { shell_tool: false, unified_exec: false, view_image: false, goals: false, web_search: false, image_generation: false } } });
  expect(sent.filter(({ id, method }) => (id === "shell-1" || id === "patch-1") && !method).map(({ result }) => result))
    .toEqual([{ decision: "decline" }, { decision: "decline" }]);
  expect(events.some(({ type }) => type === "permission")).toBe(false);
});

test("Codex separates reasoning summary parts so their headings do not run together", async () => {
  const { run, events } = await openCodex((send) => {
    const summary = (itemId: string, summaryIndex: number, delta: string) => send({ method: "item/reasoning/summaryTextDelta",
      params: { threadId: "thread", turnId: "turn", itemId, summaryIndex, delta } });
    summary("r1", 0, "**Setting up workbook**");
    summary("r1", 0, " now");
    summary("r1", 1, "**Preparing data**");
    summary("r2", 0, "**Checking totals**");
    send({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } });
  });
  await run();
  expect(events.filter(({ type }) => type === "reasoning")).toEqual([
    { type: "reasoning", delta: "**Setting up workbook**" }, { type: "reasoning", delta: " now" },
    { type: "reasoning", delta: "\n\n**Preparing data**" }, { type: "reasoning", delta: "\n\n**Checking totals**" },
  ]);
});

test("announces an OwnBot dynamic tool item before sending the actual call to the host", async () => {
  const args = { template: "flow", summary: "Request routing." };
  const item = { type: "dynamicToolCall", id: "visual", namespace: "ownbot", tool: "ui_show", arguments: args };
  const onToolStart = vi.fn();
  const tool = { name: "ui_show", description: "Show a visual", inputSchema: { type: "object" as const } };
  const { run, call, events } = await openCodex((send) => {
    const scope = { threadId: "thread", turnId: "turn" };
    send({ method: "item/started", params: { ...scope, turnId: "other", item } });
    send({ method: "item/started", params: { ...scope, item } });
    send({ id: "call-1", method: "item/tool/call", params: { ...scope, namespace: item.namespace, tool: item.tool, arguments: args } });
  }, [tool], undefined, onToolStart);
  await run();
  expect(onToolStart).toHaveBeenCalledExactlyOnceWith(item.id, tool.name, args);
  expect(call).toHaveBeenCalledExactlyOnceWith(tool.name, args);
  expect(onToolStart.mock.invocationCallOrder[0]).toBeLessThan(call.mock.invocationCallOrder[0]!);
  expect(events.some(({ type }) => type === "tool-arguments")).toBe(false);
});
