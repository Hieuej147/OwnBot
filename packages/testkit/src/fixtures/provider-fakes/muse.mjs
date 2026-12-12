// A fake `muse serve` speaking the Muse Session Protocol (JSON-RPC 2.0 lines) for the Muse adapter
// and sign-in tests. Session: initialize, session/start or session/resume (unknown "missing-*"
// sessions are refused). Each turn: reasoning and message deltas, an approval for a command decided
// by approval/decide, a call of the OwnBot MCP tool get_current_time through the session's MCP
// server, token usage and turn/completed. Sign-in: account/loginStart gives a device code and
// account/loginCompleted follows (refused when started with --refuse). Log: FAKE_PROVIDER_LOG.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (entry) => process.env.FAKE_PROVIDER_LOG && appendFileSync(process.env.FAKE_PROVIDER_LOG, `${JSON.stringify(entry)}\n`);
const send = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
const notify = (method, params) => send({ method, params });
log({ argv: process.argv.slice(2), key: process.env.META_API_KEY ?? null });
let mcp = null;
let counter = 0;
let occupancyInSnapshot = false;
const decisions = new Map();

async function callMcp(method, params, mcpSession) {
  const response = await fetch(mcp.url, {
    method: "POST",
    headers: { ...mcp.headers, "content-type": "application/json", accept: "application/json, text/event-stream", ...(mcpSession ? { "mcp-session-id": mcpSession } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++counter, method, params }),
  });
  return { session: response.headers.get("mcp-session-id"), status: response.status, body: await response.json().catch(() => null) };
}

async function turn(sessionId, turnId, input) {
  const item = (itemId, kind) => notify("item/started", { sessionId, item: { itemId, kind, revision: 1, status: "inProgress", turnId } });
  const delta = (itemId, text) => notify("item/delta", { sessionId, itemId, field: "text", delta: text });
  item("r1", "reasoning");
  delta("r1", "considering");
  item("m1", "agentMessage");
  delta("m1", `You said ${input.at(-1).text}. `);
  const decided = new Promise((resolve) => decisions.set("a1", resolve));
  notify("approval/requested", {
    sessionId, approvalId: "a1", currentRequirementId: { approvalId: "a1", sourceIndex: 0 },
    availableChoices: [{ choiceId: "yes", decision: "approved", scope: "once" }, { choiceId: "always", decision: "approved", scope: "session" }, { choiceId: "no", decision: "denied", scope: "once" }],
    subject: input.at(-1).text === "network approval" ? { kind: "network", host: "example.com", protocol: "https", port: 443 }
      : { kind: "command", command: "printf ok" },
  });
  const choice = await decided;
  let tool = null;
  if (mcp) {
    const init = await callMcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-muse", version: "1" } });
    tool = await callMcp("tools/call", { name: "get_current_time", arguments: {} }, init.session);
  }
  log({ choice, tool: tool && { status: tool.status, result: tool.body?.result }, blocks: input.length });
  delta("m1", choice === "yes" ? "Ran it." : "Skipped it.");
  if (input.at(-1).text === "automatic compaction") {
    notify("item/completed", { sessionId, item: {
      itemId: "compact-auto", kind: "compaction", status: "completed", outcome: "compacted", trigger: "auto", turnId, tokensBefore: 80, tokensAfter: 45,
    } });
  }
  notify("session/contextUsage", { sessionId, usedTokens: 46, windowTokens: 100 });
  notify("session/tokenUsage", { sessionId, turnId, cumulative: { promptTokens: 6, outputTokens: 3, totalTokens: 9 } });
  notify("turn/completed", { sessionId, turnId, terminal: "completed" });
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const frame = JSON.parse(line);
  const reply = (result) => send({ id: frame.id, result });
  const params = frame.params ?? {};
  switch (frame.method) {
    case "initialize":
      log({ initialize: params.capabilities });
      reply({ schema: { version: 1, fingerprint: "fake" }, grantedCapabilities: ["sessionMcp"], sessionDurability: "durable" });
      break;
    case "session/start":
    case "session/resume":
      mcp = params.config?.mcpServers?.ownbot ?? null;
      log({ [frame.method]: { sessionId: params.sessionId, workspaceRoot: params.workspaceRoot ?? null, modelId: params.modelId ?? null, mcp: mcp?.transport ?? null } });
      if (params.sessionId.startsWith("missing-")) send({ id: frame.id, error: { code: -32010, message: "session not found" } });
      else reply({ session: { sessionId: params.sessionId } });
      break;
    case "session/setModel":
      log({ model: params.model });
      reply({ commandId: params.commandId, status: "accepted" });
      break;
    case "session/setApprovalMode":
      log({ approvalMode: params.mode });
      reply({ commandId: params.commandId, status: "accepted", effectiveMode: { mode: params.mode } });
      break;
    case "turn/start":
      log({ effort: params.reasoningEffort ?? null });
      occupancyInSnapshot = params.input.at(-1).text === "context sample in snapshot";
      reply({ turnId: params.commandId, commandId: params.commandId });
      void turn(params.sessionId, params.commandId, params.input);
      break;
    case "session/compact":
      reply({ commandId: params.commandId, status: "accepted" });
      notify("item/completed", { sessionId: params.sessionId, item: {
        itemId: "compact-manual", kind: "compaction", status: "completed", outcome: "compacted", trigger: "manual", turnId: "previous-turn", tokensBefore: 46, tokensAfter: 20,
        summary: "Fixture summary stays inside Muse.",
      } });
      if (!occupancyInSnapshot) notify("session/contextUsage", { sessionId: params.sessionId, usedTokens: 21, windowTokens: 100 });
      break;
    case "session/read":
      reply({ session: { sessionId: params.sessionId }, history: {
        snapshot: { state: { contextUsage: { usedTokens: 21, windowTokens: 100 } } },
      } });
      break;
    case "approval/decide":
      reply({ commandId: params.commandId });
      decisions.get(params.approvalId)?.(params.choiceId);
      break;
    case "account/read":
      reply(process.argv.includes("--signed-in") ? { state: "accountLogin", label: "someone" } : { state: "loggedOut", credentialRequired: true });
      break;
    case "account/loginStart":
      reply({ verificationUrl: "https://www.meta.ai/device", userCode: "WXYZ-1234" });
      setTimeout(() => notify("account/loginCompleted", process.argv.includes("--refuse") ? { outcome: "denied", message: "no payment method" } : { outcome: "granted" }), 50);
      break;
    default:
      if (frame.id !== undefined && frame.method) reply({});
  }
}
