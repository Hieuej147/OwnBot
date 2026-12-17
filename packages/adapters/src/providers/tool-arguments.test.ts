import type { ProviderProcess, ProviderSessionFactory } from "@ownbot/adapter-kit";
import { expect, test, vi } from "vitest";
import { acpSession } from "./acp.ts";
import { piSession } from "./pi.ts";
import { eventQueue } from "./queue.ts";

type Command = { id?: number | string; type?: string; method?: string; params?: Record<string, unknown> };

async function collect(factory: ProviderSessionFactory, respond: (command: Command, send: (record: object) => void) => void) {
  const queue = eventQueue<Uint8Array>();
  const send = (record: object) => queue.push(Buffer.from(JSON.stringify(record) + "\n"));
  let exit!: (code: number) => void;
  const process: ProviderProcess = {
    stdout: queue.drain(), stderr: eventQueue<Uint8Array>().drain(),
    async write(data) { respond(JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8")), send); },
    async end() { queue.close(); },
    exited: new Promise((resolve) => { exit = resolve; }),
    kill() { queue.close(); exit(0); },
  };
  const signal = new AbortController().signal;
  const session = await factory({
    signal, launch: async () => process,
    tools: { list: [{ name: "ui_show", description: "", inputSchema: {} }],
      call: vi.fn(), mcp: { token: "fixture", request: vi.fn() } },
  });
  try {
    const events = [];
    for await (const event of session.turn({ signal, text: "Show stats" })) {
      if (event.type === "tool-arguments") events.push(event);
    }
    return events;
  } finally {
    await session.close();
  }
}

test("Pi RPC joins tool delta indices to the named start event", async () => {
  const events = await collect(piSession(), ({ id, type }, send) => {
    send({ type: "response", id, success: true, data: {} });
    if (type !== "prompt") return;
    for (const assistantMessageEvent of [
      { type: "toolcall_start", id: "pi-id", toolName: "mcp__ownbot__ui_show", contentIndex: 2 },
      { type: "toolcall_delta", contentIndex: 1, delta: "unrelated" },
      { type: "toolcall_delta", contentIndex: 2, delta: '{"template"' },
      { type: "toolcall_delta", contentIndex: 2, delta: ':"stats"}' },
      { type: "toolcall_end", contentIndex: 2 },
    ]) send({ type: "message_update", assistantMessageEvent });
    send({ type: "agent_settled" });
  });
  expect(events).toEqual(["", '{"template"', ':"stats"}'].map((delta) =>
    ({ type: "tool-arguments", callKey: "pi-id", tool: "ui_show", delta })));
});

test.each([true, false])("ACP decodes Kimi cumulative arguments only when configured (%s)", async (cumulativeToolArguments) => {
  const events = await collect(acpSession(["acp"], { cumulativeToolArguments }), ({ id, method }, send) => {
    const reply = (result: object) => send({ jsonrpc: "2.0", id, result });
    if (method === "initialize") reply({ protocolVersion: 1 });
    else if (method === "session/new") reply({ sessionId: "session" });
    else if (method === "session/prompt") {
      const update = (sessionUpdate: string, text: string, status = "in_progress") => send({
        jsonrpc: "2.0", method: "session/update", params: { sessionId: "session", update: {
          sessionUpdate, toolCallId: "acp-id", status, title: "ui_show",
          content: [{ type: "content", content: { type: "text", text } }],
        } },
      });
      update("tool_call", "");
      update("tool_call_update", '{"template"');
      update("tool_call_update", '{"template":"stats"}');
      update("tool_call_update", "tool output", "completed");
      reply({ stopReason: "end_turn" });
    }
  });
  const expected = ["", '{"template"', ':"stats"}', ""].map((delta, index) =>
    ({ type: "tool-arguments", callKey: "acp-id", tool: "ui_show", delta, ...(index === 3 ? { discarded: true } : {}) }));
  expect(events).toEqual(cumulativeToolArguments ? expected : []);
});

test.each([true, false])("ACP chat honors the selected model's explicit effort support (%s)", async (supportsReasoningEffort) => {
  const configureEffort = vi.fn();
  const open = acpSession(["acp"]);
  await collect((start) => open({ ...start, model: "selected", thinkingLevel: "xhigh" }), ({ id, method, params }, send) => {
    const reply = (result: object) => send({ jsonrpc: "2.0", id, result });
    if (method === "initialize") reply({ protocolVersion: 1 });
    else if (method === "session/new") reply({
      sessionId: "session",
      models: {
        currentModelId: "selected",
        availableModels: [{ modelId: "selected", name: "Selected", _meta: {
          supportsReasoningEffort, reasoningEfforts: [{ reasoningEffort: "extra-high" }],
        } }],
      },
    });
    else if (method === "session/set_model" || method === "session/set_config_option") {
      configureEffort(params);
      reply({});
    } else if (method === "session/prompt") reply({ stopReason: "end_turn" });
  });
  if (supportsReasoningEffort) {
    expect(configureEffort).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session", modelId: "selected", _meta: { reasoningEffort: "extra-high" },
    });
  } else {
    expect(configureEffort).not.toHaveBeenCalled();
  }
});
