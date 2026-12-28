// A fake ACP agent (JSON-RPC 2.0 over stdio) for the ACP adapter tests. session/new or
// session/load, then each prompt: a thought and text chunks, a permission request for a command,
// a call of the OwnBot MCP tool get_current_time through the HTTP server it was given, and a
// stop reason with usage. Its argv, sessions and answers go to FAKE_PROVIDER_LOG as JSON lines.
import { appendFileSync, existsSync, mkdirSync, rmSync, watch, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";

import { pathToFileURL } from "node:url";

export function fakeAcp(send, log, argv, authFailure, signedInFromFile = false) {
  const waiting = new Map();
  let counter = 100;
  const ask = (method, params) => new Promise((resolve) => {
    const id = ++counter;
    waiting.set(id, resolve);
    send({ id, method, params });
  });
  log({ argv: argv });
  let mcp;
  let canElicit = false;
  // Started as Antigravity (--gemini-dir=), sessions need sign-in until the client authenticates with gemini-api-key.
  const antigravity = argv.some((arg) => arg.startsWith("--gemini-dir="));
  let signedIn = !antigravity || signedInFromFile;
  const config = (model) => {
    const choices = (...values) => values.map((value) => ({ value, name: value }));
    return [
      { type: "select", category: "model", id: "provider", name: "Provider", currentValue: "host", options: choices("host") },
      { type: "select", category: "model", id: "model", name: "Model", currentValue: model,
        options: [{ group: "models", name: "Models", options: choices("small", "large") }] },
      { type: "select", category: "thought_level", id: "effort", name: "Effort", currentValue: "low", options: choices("low", "extra-high") },
    ];
  };

  async function callMcp(method, params, session) {
    const response = await fetch(mcp.url, {
      method: "POST",
      headers: { ...Object.fromEntries(mcp.headers.map(({ name, value }) => [name, value])), "content-type": "application/json", accept: "application/json, text/event-stream", ...(session ? { "mcp-session-id": session } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++counter, method, params }),
    });
    return { session: response.headers.get("mcp-session-id"), status: response.status, body: await response.json().catch(() => null) };
  }

  async function prompt(id, params) {
    const update = (body) => send({ method: "session/update", params: { sessionId: params.sessionId, update: body } });
    const scenario = params.prompt.at(-1).text;
    if (scenario === "choose target") {
      if (canElicit) {
        const elicitation = await ask("elicitation/create", {
          mode: "form", sessionId: params.sessionId, message: "Choose a deployment target.",
          requestedSchema: { type: "object", required: ["target"], properties: {
            target: { type: "string", title: "Target", oneOf: [
              { const: "preview", title: "Preview" }, { const: "staging", title: "Staging" },
            ] },
          } },
        });
        log({ elicitation });
      }
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }
    if (scenario.includes("This private setup is for your first interaction.")) {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi! I am ready to help." } });
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }
    if (scenario.endsWith("First ACP context turn") || scenario.endsWith("Second ACP context turn")) {
      const handedOff = scenario.includes("Previous conversation excerpts") && scenario.includes("First ACP context turn");
      const text = scenario.endsWith("First ACP context turn") ? "First ACP turn answered." : handedOff ? "Previous conversation received." : "Previous conversation missing.";
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      update({ sessionUpdate: "usage_update", used: 85, size: 100 });
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "considering" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `You said ${params.prompt.at(-1).text}. ` } });
    if (scenario === "plan") {
      update({ sessionUpdate: "plan", entries: [{ content: "Đọc ghi chú", priority: "high", status: "in_progress" }, { content: "Tóm tắt", priority: "medium", status: "pending" }] });
      update({ sessionUpdate: "plan", entries: [{ content: "Đọc ghi chú", priority: "high", status: "completed" }, { content: "Tóm tắt", priority: "medium", status: "completed" }] });
    }
    if (scenario === "native activity") {
      update({ sessionUpdate: "tool_call", toolCallId: "read", kind: "read", title: "Read notes", rawInput: { path: "/workspace/notes.md" }, status: "pending" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "read", status: "in_progress" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed", content: [{ type: "content", content: { type: "text", text: "notes" } }] });
      update({ sessionUpdate: "tool_call", toolCallId: "ownbot", title: "ownbot__get_current_time", status: "in_progress" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "ownbot", status: "completed" });
      update({ sessionUpdate: "tool_call", toolCallId: "t1", kind: "execute", title: "Run printf", status: "pending" });
    }
    const scenarios = {
      "gemini command": { kind: "execute", rawInput: { CommandLine: "ls -la", WaitMsBeforeAsync: 5000, toolSummary: "List files" } },
      "argv command": { kind: "execute", rawInput: { command: ["ls", "-la"] } },
      "read permission": { kind: "read", locations: [{ path: "/workspace/notes.md" }] },
      "search permission": { kind: "search", rawInput: { pattern: "notes" } },
      "web search approval": { kind: "search", name: "google_web_search", rawInput: { query: "weather" } },
      "native command named like MCP": { kind: "execute", title: "ownbot__get_current_time", rawInput: { command: "printf ok" } },
    };
    const toolCall = scenarios[scenario] ?? (scenario === "fetch approval"
      ? { kind: "fetch", title: "Open page", rawInput: { url: "https://example.com" } }
      : scenario === "structured approval"
        ? { kind: "execute", title: "Run structured command", rawInput: { command: { program: "printf", args: ["ok"] } } }
        : { kind: "execute", title: "Run printf", rawInput: { command: "printf ok" } });
    const permission = await ask("session/request_permission", {
      sessionId: params.sessionId,
      toolCall: { toolCallId: "t1", ...toolCall },
      options: [
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        ...(scenario === "persistent approval only" ? [] : [{ optionId: "yes", name: "Allow", kind: "allow_once" }]),
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    });
    if (scenario === "cancel on rejection" && permission.outcome.optionId === "no") {
      log({ permission: permission.outcome, tool: null });
      send({ id, result: { stopReason: "cancelled" } });
      return;
    }
    if (scenario === "native activity") {
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    }
    let tool = null;
    if (mcp) {
      const init = await callMcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
      tool = await callMcp("tools/call", { name: "get_current_time", arguments: {} }, init.session);
    }
    log({ permission: permission.outcome, tool: tool && { status: tool.status, result: tool.body?.result } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: permission.outcome.optionId === "yes" ? "Ran it." : "Skipped it." } });
    update({ sessionUpdate: "usage_update", used: 85, size: 100 });
    update({ sessionUpdate: "usage_update", used: 90, size: 0 });
    send({ id, result: { stopReason: "end_turn", usage: { totalTokens: 9, inputTokens: 6, outputTokens: 3 } } });
  }

  return (message) => {
    if (message.method === undefined && waiting.has(message.id)) {
      waiting.get(message.id)(message.result);
      waiting.delete(message.id);
    } else if (message.method === authFailure && authFailure) {
      send({ id: message.id, error: { code: -32000, message: "Authentication required" } });
    } else if (message.method === "initialize") {
      canElicit = message.params.clientCapabilities?.elicitation?.form != null;
      send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }, authMethods: antigravity ? [{ id: "gemini-api-key", name: "Key" }] : [] } });
    } else if (message.method === "authenticate") {
      log({ authenticate: message.params.methodId });
      signedIn = message.params.methodId === "gemini-api-key";
      send({ id: message.id, result: {} });
    } else if ((message.method === "session/new" || message.method === "session/load") && !signedIn) {
      send({ id: message.id, error: { code: -32000, message: "Authentication required" } });
    } else if (message.method === "session/new" || message.method === "session/load") {
      mcp = message.params.mcpServers.find((server) => server.name === "ownbot");
      log({ [message.method]: { sessionId: message.params.sessionId ?? null, cwd: message.params.cwd, mcp: Boolean(mcp) } });
      if (message.params.sessionId === "missing-session") send({ id: message.id, error: { code: -32002, message: "session not found" } });
      else send({ id: message.id, result: {
        ...(message.method === "session/new" ? { sessionId: `fake-acp-session-${crypto.randomUUID()}` } : {}),
        ...(antigravity ? { models: { currentModelId: "small", availableModels: [
          { modelId: "large", name: "Large", _meta: { reasoningEfforts: [{ value: "off" }] } },
        ] } } : { configOptions: config("small") }),
      } });
    } else if (message.method === "session/set_config_option") {
      log({ config: message.params });
      send({ id: message.id, result: { configOptions: config(message.params.value) } });
    } else if (message.method === "session/set_model") {
      log({ model: message.params });
      send({ id: message.id, result: {} });
    } else if (message.method === "session/prompt") {
      log({ prompt: message.params.sessionId });
      // Antigravity loads a session whose history is gone and only fails its first prompt.
      if (message.params.sessionId === "forgotten-session") {
        send({ id: message.id, error: { code: -32603, message: "Failed to send user message: not_found: trajectory not found: forgotten-session: not found" } });
      } else void prompt(message.id, message.params);
    }
  };
}

async function waitForOpenCodeApproval(file) {
  if (!file) {
    await new Promise((resolve) => process.stdin.once("data", resolve));
    return;
  }
  if (existsSync(file)) return;
  await new Promise((resolve) => {
    let watcher;
    const done = () => { watcher.close(); resolve(); };
    watcher = watch(dirname(file), (_event, changed) => {
      if (changed?.toString() === basename(file) && existsSync(file)) {
        done();
      }
    });
    if (existsSync(file)) done();
  });
}

async function fakeOpenCodeAuth(argv) {
  const dataHome = process.env.XDG_DATA_HOME ?? process.env.HOME ?? "/tmp";
  const marker = join(dataHome, "opencode", ".ownbot-test-auth");
  if (argv.join(" ") === "auth list --standalone --format json") {
    process.stdout.write(existsSync(marker) ? '[{"integration":"opencode","label":"test"}]\n' : "[]\n");
    return true;
  }
  if (argv[0] === "auth" && argv[1] === "logout") {
    rmSync(marker, { force: true });
    return true;
  }
  if (argv.join(" ") !== "auth login opencode --standalone --method device") return false;
  const approval = process.env.FAKE_OPENCODE_APPROVAL_FILE;
  const approved = waitForOpenCodeApproval(approval);
  process.stdout.write("\x1b[?25l\x1b[999D\x1b[J●  Enter code: TXWG-PRBM\n●  https://opencode.ai/console/device?user_code=TXWG-PRBM&client_id=opencode-cli\n◇  Waiting for authorization...\x1b[?25h\n");
  await approved;
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, "approved");
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!await fakeOpenCodeAuth(process.argv.slice(2))) {
    const receive = fakeAcp(
      (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`),
      (entry) => process.env.FAKE_PROVIDER_LOG && appendFileSync(process.env.FAKE_PROVIDER_LOG, `${JSON.stringify(entry)}\n`),
      process.argv.slice(2),
    );
    for await (const line of createInterface({ input: process.stdin })) {
      if (line.trim()) receive(JSON.parse(line));
    }
  }
}
