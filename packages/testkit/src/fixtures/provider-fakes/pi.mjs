// A fake Pi in RPC mode for the Pi adapter tests. Each prompt: a thought and text deltas, a select
// dialog (which the client must cancel), the extension's permission confirm for a command, a call of
// the OwnBot MCP tool get_current_time through OWNBOT_MCP_URL (the computer's relay), the assistant
// message with usage, and agent_settled. switch_session loads a session file unless it is missing.
// Its argv, sessions and answers go to FAKE_PROVIDER_LOG as JSON lines.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (entry) => process.env.FAKE_PROVIDER_LOG && appendFileSync(process.env.FAKE_PROVIDER_LOG, `${JSON.stringify(entry)}\n`);
const send = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const respond = (command, data, error) => send({ id: command.id, type: "response", command: command.type, success: !error, ...(error ? { error } : { data }) });
const waiting = new Map();
const dialog = (method, title, message) => new Promise((resolve) => {
  const id = `ui-${waiting.size + 1}-${method}`;
  waiting.set(id, resolve);
  send({ type: "extension_ui_request", id, method, title, message });
});
log({ argv: process.argv.slice(2), mcp: Boolean(process.env.OWNBOT_MCP_URL) });
let session = null;
let counter = 0;
let contextTokens = 55;

async function callMcp(method, params, mcpSession) {
  const response = await fetch(`${process.env.OWNBOT_MCP_URL}/ownbot`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.OWNBOT_MCP_TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...(mcpSession ? { "mcp-session-id": mcpSession } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++counter, method, params }),
  });
  return { session: response.headers.get("mcp-session-id"), status: response.status, body: await response.json().catch(() => null) };
}

async function prompt(command) {
  respond(command, { disposition: "started" });
  session ??= `${process.argv[process.argv.indexOf("--session-dir") + 1]}/2026-11-21T00-00-00.000Z_fake-session.jsonl`;
  const update = (assistantMessageEvent) => send({ type: "message_update", usage: {}, assistantMessageEvent });
  send({ type: "agent_start" });
  if (command.message === "automatic compaction") {
    send({ type: "compaction_start", reason: "threshold" });
    send({ type: "compaction_end", result: { tokensBefore: 95 }, aborted: false, willRetry: false });
  }
  update({ type: "thinking_delta", contentIndex: 0, delta: "considering" });
  update({ type: "text_delta", contentIndex: 1, delta: `You said ${command.message}. ` });
  const picked = await dialog("select", "Pick one", "a or b");
  const confirmed = await dialog("confirm", "ownbot.permission", JSON.stringify({ tool: "bash", input: { command: "printf ok" } }));
  let tool = null;
  if (process.env.OWNBOT_MCP_URL) {
    const init = await callMcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-pi", version: "1" } });
    tool = await callMcp("tools/call", { name: "get_current_time", arguments: {} }, init.session);
  }
  log({ select: picked, confirm: confirmed, tool: tool && { status: tool.status, result: tool.body?.result } });
  update({ type: "text_delta", contentIndex: 1, delta: confirmed.confirmed ? "Ran it." : "Skipped it." });
  send({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 6, output: 3, cost: { total: 0.01 } } } });
  send({ type: "agent_end", messages: [], willRetry: false });
  send({ type: "agent_settled", aborted: false });
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const command = JSON.parse(line);
  if (command.type === "extension_ui_response") {
    waiting.get(command.id)?.(command);
    waiting.delete(command.id);
  } else if (command.type === "switch_session") {
    log({ switch_session: command.sessionPath });
    if (command.sessionPath.endsWith("missing.jsonl")) respond(command, undefined, "Session file not found");
    else { session = command.sessionPath; respond(command, { cancelled: false }); }
  } else if (command.type === "prompt") {
    void prompt(command);
  } else if (command.type === "get_state") {
    respond(command, { sessionFile: session });
  } else if (command.type === "get_session_stats") {
    respond(command, { contextUsage: { tokens: contextTokens, contextWindow: 100 } });
  } else if (command.type === "compact") {
    send({ type: "compaction_start", reason: "manual" });
    const result = { tokensBefore: contextTokens, summary: "Fixture summary stays inside Pi." };
    contextTokens = 20;
    send({ type: "compaction_end", result, aborted: false, willRetry: false });
    respond(command, result);
  } else if (command.type === "set_model") {
    log({ model: [command.provider, command.modelId] });
    respond(command, {});
  } else if (command.type === "set_thinking_level") {
    log({ effort: command.level });
    respond(command, {});
  } else {
    respond(command, {});
  }
}
