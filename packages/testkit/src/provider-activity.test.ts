import { PassThrough } from "node:stream";
import { expect, test } from "vitest";
import type { ProviderEvent, ProviderLaunch, ProviderSessionFactory } from "@ownbot/adapter-kit";
import { PROVIDER_SESSIONS } from "@ownbot/adapters";
import { recordingTools } from "./provider-fakes.ts";

type Reply = (value: Record<string, unknown>) => void;

function wire(receive: (message: Record<string, unknown>, send: Reply) => void): ProviderLaunch {
  return async () => {
    const stdout = new PassThrough();
    let handleExit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { handleExit = resolve; });
    const close = () => { stdout.end(); handleExit(0); };
    const send: Reply = (value) => { stdout.write(JSON.stringify(value) + "\n"); };
    let pending = "";
    return {
      stdout, stderr: new PassThrough(), exited, end: async () => close(), kill: close,
      async write(input) {
        pending += typeof input === "string" ? input : Buffer.from(input).toString();
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const line of lines) if (line.trim()) receive(JSON.parse(line), send);
      },
    };
  };
}

async function collect(start: ProviderSessionFactory, launch: ProviderLaunch) {
  const signal = new AbortController().signal;
  const session = await start({ launch, tools: recordingTools(), signal });
  const events: ProviderEvent[] = [];
  try {
    for await (const event of session.turn({ text: "hello", signal })) {
      events.push(event);
      if (event.type === "permission") await session.answerPermission(event.request.requestId, true);
    }
  } finally {
    await session.close();
  }
  expect(events.at(-1)).toEqual({ type: "done" });
  return events.filter((event) => event.type === "activity" || event.type === "tool-result");
}

test("Claude reports top-level tool uses and matching results, skipping OwnBot and nested tools", async () => {
  const launch = wire((message, reply) => {
    if (message.type === "control_request") {
      reply({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { commands: [], models: [], account: {} } } });
    }
    if (message.type !== "user") return;
    const base = { uuid: crypto.randomUUID(), session_id: "fake", parent_tool_use_id: null };
    const use = (id: string, name: string) => ({ type: "tool_use", id, name, input: { file_path: "notes.md" } });
    reply({ ...base, type: "assistant", message: { content: [use("read", "Read"), use("mcp", "mcp__ownbot__get_current_time")] } });
    reply({ ...base, type: "assistant", parent_tool_use_id: "nested", message: { content: [use("nested-read", "Read")] } });
    reply({ ...base, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "read", content: "notes" }] } });
    reply({ ...base, type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 });
  });
  expect(await collect(PROVIDER_SESSIONS.claude!, launch)).toMatchObject([
    { id: "read", tool: "Read", input: { file_path: "notes.md" }, phase: "started" },
    { id: "read", phase: "completed", output: "notes" },
  ]);
});

test("Pi correlates execution with an extension confirm and reports independent tool activity", async () => {
  const launch = wire((message, send) => {
    const execution = (id: string, name: string) => {
      send({ type: "tool_execution_start", toolCallId: id, toolName: name, args: { path: "notes.md" } });
      send({ type: "tool_execution_end", toolCallId: id, toolName: name, result: { content: [{ type: "text", text: "notes" }] }, isError: false });
    };
    if (message.type === "prompt") {
      send({ type: "response", id: message.id, command: "prompt", success: true, data: { disposition: "started" } });
      execution("read", "read");
      execution("ownbot", "mcp__ownbot__get_current_time");
      send({ type: "extension_ui_request", id: "confirm", method: "confirm", title: "ownbot.permission",
        message: JSON.stringify({ tool: "read", input: { path: "notes.md" }, toolCallId: "requested" }) });
    } else if (message.type === "extension_ui_response") {
      if (message.confirmed) execution("requested", "read");
      send({ type: "agent_settled" });
    } else {
      send({ type: "response", id: message.id, command: message.type, success: true, data: {} });
    }
  });
  expect(await collect(PROVIDER_SESSIONS.pi!, launch)).toMatchObject([
    { id: "read", tool: "read", phase: "started" },
    { id: "read", phase: "completed" },
    { type: "tool-result", requestId: "pi-1", failed: false },
  ]);
});

test("Muse displays self-run item output and ignores bridged tool items", async () => {
  const launch = wire((message, send) => {
    const params = message.params as Record<string, unknown> | undefined;
    const response = (result: unknown) => send({ jsonrpc: "2.0", id: message.id, result });
    const notify = (method: string, payload: object) => send({ jsonrpc: "2.0", method, params: { sessionId: params?.sessionId, ...payload } });
    if (message.method === "initialize") response({ schema: { version: 1, fingerprint: "fake" }, grantedCapabilities: ["sessionMcp"], sessionDurability: "durable" });
    if (message.method === "session/start") response({ session: { sessionId: params?.sessionId } });
    if (message.method !== "turn/start") return;
    const turnId = params?.commandId;
    response({ turnId, commandId: turnId });
    const item = { itemId: "shell", kind: "toolCall", tool: "bash", args: '{"command":"ls"}', turnId };
    notify("item/started", { item: { ...item, status: "inProgress" } });
    notify("item/delta", { itemId: "shell", field: "output", delta: "notes.md" });
    notify("item/completed", { item: { ...item, status: "completed", visibleOutput: "notes.md" } });
    notify("item/completed", { item: { ...item, itemId: "ownbot", tool: "mcp__ownbot__get_current_time", status: "completed" } });
    notify("turn/completed", { turnId, terminal: "completed" });
  });
  expect(await collect(PROVIDER_SESSIONS.muse!, launch)).toMatchObject([
    { id: "shell", tool: "bash", input: { command: "ls" }, phase: "started" },
    { id: "shell", phase: "completed", output: "notes.md" },
  ]);
});
