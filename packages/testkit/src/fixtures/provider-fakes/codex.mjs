// A fake `codex app-server` for the Codex adapter tests (newline JSON-RPC without "jsonrpc").
// thread/start or thread/resume, then each turn: reasoning and text deltas, a command approval,
// a file change approval, a dynamic tool call, token usage and turn/completed. Its argv, the
// thread settings and what it was answered go to FAKE_PROVIDER_LOG as JSON lines.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (entry) => process.env.FAKE_PROVIDER_LOG && appendFileSync(process.env.FAKE_PROVIDER_LOG, `${JSON.stringify(entry)}\n`);
export function fakeCodexAppServer(send, log) {
  const waiting = new Map();
  let counter = 100;
  const ask = (method, params) => new Promise((resolve) => {
    const id = ++counter;
    waiting.set(id, resolve);
    send({ id, method, params });
  });
  let threadId;
  function occupancy(scope, totalTokens, modelContextWindow = 100) {
    send({ method: "thread/tokenUsage/updated", params: { ...scope, tokenUsage: {
      last: { inputTokens: 5, outputTokens: 3, totalTokens }, total: { totalTokens: 999 }, modelContextWindow,
    } } });
  }

  async function turn(id, params) {
    const turnId = `turn-${id}`;
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
    const scope = { threadId, turnId };
    send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
    const text = params.input[0].text;
    const welcome = text.includes("This private setup is for your first interaction.");
    if (welcome || text.endsWith("Keep this earlier exchange")) {
      const delta = welcome ? "Hi! I am ready to help." : "You said Keep this earlier exchange.";
      send({ method: "item/agentMessage/delta", params: { ...scope, itemId: "m1", delta } });
      occupancy(scope, 65);
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
      return;
    }
    if (text === "plan") {
      const plan = (steps) => send({ method: "turn/plan/updated", params: { ...scope, explanation: null, plan: steps } });
      plan([{ step: "Thu thập số liệu", status: "inProgress" }, { step: "Viết báo cáo", status: "pending" }]);
      // Another turn's plan is not this run's.
      send({ method: "turn/plan/updated", params: { threadId, turnId: "turn-other", explanation: null, plan: [{ step: "Other", status: "pending" }] } });
      plan([{ step: "Thu thập số liệu", status: "completed" }, { step: "Viết báo cáo", status: "completed" }, { step: "", status: "pending" }]);
      send({ method: "item/agentMessage/delta", params: { ...scope, itemId: "m1", delta: "Done." } });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
      return;
    }
    const item = (method, item) => send({ method, params: { ...scope, item } });
    item("item/started", { type: "reasoning", id: "r1", summary: [], content: [] });
    send({ method: "item/reasoning/summaryTextDelta", params: { ...scope, itemId: "r1", delta: "planning", summaryIndex: 0 } });
    item("item/completed", { type: "reasoning", id: "r1", summary: ["planning"], content: [] });
    send({ method: "item/agentMessage/delta", params: { ...scope, itemId: "m1", delta: `You said ${params.input[0].text}. ` } });
    // This message completes before the command starts; cli-runtime tests cover a tool that starts mid-text.
    item("item/completed", { type: "agentMessage", id: "m1", text: `You said ${params.input[0].text}. ` });
    item("item/started", { type: "commandExecution", id: "c1", status: "inProgress" });
    const command = await ask("item/commandExecution/requestApproval", { ...scope, itemId: "c1", command: "printf ok", cwd: "/workspace", startedAtMs: 0 });
    const commandItem = { type: "commandExecution", id: "c1", status: command.decision === "accept" ? "completed" : "declined", aggregatedOutput: command.decision === "accept" ? "ok\0" : null };
    item("item/completed", commandItem);
    item("item/completed", commandItem);
    send({ method: "item/started", params: { ...scope, item: { type: "fileChange", id: "f1", changes: [{ path: "/workspace/notes.md", kind: { type: "add" }, diff: "" }], status: "inProgress" } } });
    const change = await ask("item/fileChange/requestApproval", { ...scope, itemId: "f1", startedAtMs: 0 });
    item("item/completed", { type: "fileChange", id: "f1", status: change.decision === "accept" ? "completed" : "declined" });
    const tool = await ask("item/tool/call", { ...scope, callId: "t1", namespace: "ownbot", tool: "get_current_time", arguments: {} });
    if (params.input[0].text === "inspect dynamic tool namespaces") {
      const browser = await ask("item/tool/call", { ...scope, callId: "t2", namespace: "ownbot_browser", tool: "request_takeover", arguments: {} });
      const wrongNamespace = await ask("item/tool/call", { ...scope, callId: "t3", namespace: "ownbot", tool: "request_takeover", arguments: {} });
      log({ browser, wrongNamespace });
    }
    if (params.input[0].text === "activity") {
      item("item/started", { type: "commandExecution", id: "self-run", command: "ls /workspace", status: "inProgress" });
      send({ method: "item/commandExecution/outputDelta", params: { ...scope, itemId: "self-run", delta: "notes.md" } });
      item("item/completed", { type: "commandExecution", id: "self-run", status: "completed", aggregatedOutput: "notes.md" });
      item("item/started", { type: "webSearch", id: "search", query: "news" });
      item("item/completed", { type: "webSearch", id: "search", query: "news" });
      item("item/started", { type: "fileChange", id: "silent", changes: [{ path: "/workspace/local.md" }], status: "inProgress" });
      item("item/completed", { type: "fileChange", id: "silent", status: "completed" });
      item("item/started", { type: "mcpToolCall", id: "remote", server: "external", tool: "lookup", arguments: { name: "note" } });
      item("item/completed", { type: "mcpToolCall", id: "remote", server: "external", tool: "lookup", status: "failed", error: { message: "Unavailable" } });
      item("item/started", { type: "mcpToolCall", id: "ownbot", server: "ownbot", tool: "get_current_time" });
      item("item/completed", { type: "mcpToolCall", id: "ownbot", server: "ownbot", tool: "get_current_time", status: "completed" });
    }
    log({ command: command.decision, change: change.decision, tool });
    send({ method: "item/agentMessage/delta", params: { ...scope, itemId: "m2", delta: command.decision === "accept" ? "Ran it." : "Skipped it." } });
    occupancy(scope, 65);
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", error: null } } });
  }

  return (message) => {
    if (message.method === undefined && waiting.has(message.id)) {
      waiting.get(message.id)(message.result ?? { error: message.error });
      waiting.delete(message.id);
    } else if (message.method === "initialize") {
      send({ id: message.id, result: { userAgent: "fake" } });
    } else if (message.method === "config/read") {
      send({ id: message.id, result: { config: {} } });
    } else if (message.method === "thread/start") {
      threadId = "fake-codex-thread";
      log({ start: message.params });
      send({ id: message.id, result: { thread: { id: threadId } } });
    } else if (message.method === "thread/resume") {
      log({ resume: message.params.threadId });
      log({ resumeReviewer: message.params.approvalsReviewer ?? null });
      log({ resumeConfig: message.params.config });
      if (message.params.threadId === "missing-thread") send({ id: message.id, error: { code: -32600, message: "no rollout found" } });
      else { threadId = message.params.threadId; send({ id: message.id, result: { thread: { id: threadId } } }); }
    } else if (message.method === "turn/start") {
      log({ turnSettings: { model: message.params.model, effort: message.params.effort } });
      void turn(message.id, message.params);
    } else if (message.method === "turn/steer") {
      log({ steer: message.params.input[0].text });
      send({ id: message.id, result: { turnId: message.params.expectedTurnId } });
    } else if (message.method === "thread/compact/start") {
      const turnId = `compact-${message.id}`;
      const scope = { threadId, turnId };
      const item = { type: "contextCompaction", id: turnId };
      log({ compact: message.params.threadId });
      send({ id: message.id, result: {} });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
      send({ method: "item/started", params: { ...scope, item } });
      send({ method: "thread/compacted", params: scope });
      send({ method: "item/completed", params: { ...scope, item } });
      send({ method: "item/completed", params: { ...scope, item } });
      occupancy(scope, 25);
      occupancy(scope, -1);
      send({ method: "turn/completed", params: { threadId, turn: { id: "different-turn", status: "failed" } } });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
    }
  };
}

if (import.meta.main) {
  log({ argv: process.argv.slice(2) });
  const receive = fakeCodexAppServer((message) => process.stdout.write(JSON.stringify(message) + "\n"), log);
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim()) receive(JSON.parse(line));
  }
}
