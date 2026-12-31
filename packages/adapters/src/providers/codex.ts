import { CODEX_CONFIG_FLAGS, CliSessionMissingError, MCP_TOOL_PREFIX, OWNBOT_TOOL_NAMESPACES, ProviderTurnError, contextCompacted, contextUsage, ownBotToolNamespace, providerPlan, type ProviderEvent, type ProviderSessionFactory, type ProviderToolResult, type ProviderUsage } from "@ownbot/adapter-kit";
import { createHash } from "node:crypto";
import { isOwnBotMcpTool } from "../provider-mcp.ts";
import { RpcError, rpcPeer } from "./json-rpc.ts";
import { eventQueue, permissionAnswers } from "./queue.ts";

type Params = Record<string, unknown> & { threadId?: string };
type CodexEvent = ProviderEvent | { type: "dynamic-tool"; dispatch(): void };
type Item = {
  type?: string;
  id?: string;
  changes?: Array<{ path?: unknown; diff?: unknown; kind?: unknown }>;
  status?: unknown;
  aggregatedOutput?: unknown;
  exitCode?: unknown;
  command?: unknown;
  query?: unknown;
  action?: unknown;
  server?: string;
  tool?: string;
  namespace?: string;
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
};

function turnError(value: unknown): { cause?: ProviderTurnError["cause"]; message?: string } {
  if (!value || typeof value !== "object") return {};
  const fields = value as Record<string, unknown>;
  const message = typeof fields.message === "string" && fields.message ? fields.message.slice(0, 500) : undefined;
  const info = fields.codexErrorInfo;
  switch (info) {
    case "usageLimitExceeded": return { cause: "limit", message };
    case "rateLimitExceeded": return { cause: "rateLimit", message };
    case "unauthorized": return { cause: "signIn", message };
    case "modelNotFound": return { cause: "model", message };
    case "serverOverloaded":
    case "internalServerError": return { cause: "unavailable", message };
  }
  if (info && typeof info === "object") {
    const [entry, extra] = Object.entries(info);
    if (entry && !extra && ["httpConnectionFailed", "responseStreamConnectionFailed",
      "responseStreamDisconnected", "responseTooManyFailedAttempts"].includes(entry[0])) {
      const detail: unknown = entry[1];
      const status = detail && typeof detail === "object" && "httpStatusCode" in detail ? detail.httpStatusCode : undefined;
      if (status === 429) return { cause: "rateLimit", message };
      if (status === 401) return { cause: "signIn", message };
      if (status == null || (typeof status === "number" && status >= 500 && status < 600)) return { cause: "unavailable", message };
    }
  }
  return { message };
}

function stepOf(item: Item) {
  switch (item.type) {
    case "commandExecution": return { tool: "Bash", input: { command: item.command } };
    case "fileChange": return { tool: "Edit", input: { paths: item.changes?.map(({ path }) => path) } };
    case "webSearch": return { tool: "webSearch", input: { query: item.query, action: item.action } };
    case "mcpToolCall":
      if (!OWNBOT_TOOL_NAMESPACES.some((name) => item.server === name) && !isOwnBotMcpTool(item.tool ?? "")) {
        const input = item.server ? { kind: "mcp", server: item.server, rawInput: item.arguments } : item.arguments;
        return { tool: item.tool ?? item.type, input };
      }
      break;
  }
}

/** Tokens Codex keeps from one tool result; about 400 KB of text, well inside current Codex context windows. */
const CODEX_TOOL_OUTPUT_TOKEN_LIMIT = 100_000;
/** Codex refuses a thread whose dynamic tools use its own "mcp__" prefix. A server slug never starts with "_", so the name stays unique. */
const codexToolName = (name: string) => name.startsWith(MCP_TOOL_PREFIX) ? `mcp_${name.slice(MCP_TOOL_PREFIX.length)}` : name;

/**
 * Codex through its app-server (protocol from `codex app-server generate-ts --experimental`):
 * one thread per bot conversation
 * (its id is the saved session), one turn per run. Commands and file changes ask OwnBot
 * (approvalPolicy untrusted); Codex's own sandbox is off because the agent computer is the sandbox.
 * OwnBot tools are dynamic tools answered over the same stdio.
 */
export const codexSession: ProviderSessionFactory = async (start) => {
  const dynamicTools = OWNBOT_TOOL_NAMESPACES.map((name) => ({
    type: "namespace",
    name,
    description: name === "ownbot_browser" ? "OwnBot browser and desktop tools." : "OwnBot assistant tools and tool catalog.",
    tools: start.tools.list.filter((tool) => ownBotToolNamespace(tool.name) === name)
      .map((tool) => ({ type: "function", name: codexToolName(tool.name), description: tool.description, inputSchema: tool.inputSchema })),
  })).filter(({ tools }) => tools.length > 0);
  // Saved with the thread id; a thread is resumed only while the bot has the same tools.
  const toolsKey = createHash("sha256").update(JSON.stringify(dynamicTools)).digest("hex").slice(0, 16);
  const resume = !start.noTools && start.nativeTools !== "ownbot_only" && start.sessionId;
  const [savedThread, savedTools] = resume ? resume.split(":") : [];
  // thread/resume keeps the tools the thread started with, so a changed tool list needs a new
  // thread. Decided before launch: killing a launched CLI leaves the computer without a clean exit.
  if (resume && (!savedThread || savedTools !== toolsKey)) throw new CliSessionMissingError();
  const dynamicTool = (namespace: unknown, tool: unknown) => start.tools.list.find(({ name }) =>
    ownBotToolNamespace(name) === namespace && codexToolName(name) === tool);
  const answers = permissionAnswers(false);
  const abort = new AbortController();
  const stop = () => abort.abort();
  start.signal.addEventListener("abort", stop, { once: true });
  const process = await start.launch([
    ...CODEX_CONFIG_FLAGS,
    "-c", "features.hooks=false", "-c", "features.plugins=false", "-c", "features.apps=false",
    "app-server",
  ], start.signal);
  let events = eventQueue<CodexEvent>();
  const pendingTools = new Set<() => void>();
  const items = new Map<string, Item>();
  const nativeRequests = new Map<string, string[]>();
  const active = new Set<string>();
  const permissionItems = new Set<string>();
  let threadId: string | undefined;
  let usage: ProviderUsage | undefined;
  let sequence = 0;
  let operation: "manual" | "auto" | undefined;
  let runningTurn: string | undefined;
  // The reasoning part the last reasoning delta belonged to, until other output follows it.
  let reasoningPart: string | undefined;
  let lastTurnError: ReturnType<typeof turnError> | undefined;
  let interrupt: (() => void) | undefined;
  const compactionItems = new Set<string>();
  let legacyCompaction = false;
  let legacyUsage: Extract<ProviderEvent, { type: "context_usage" }> | undefined;

  const ask = async (itemId: string, tool: string, input: Record<string, unknown>) => {
    const requestId = `codex-${++sequence}`;
    const answer = answers.wait(requestId, abort.signal);
    const requests = nativeRequests.get(itemId) ?? [];
    requests.push(requestId);
    nativeRequests.set(itemId, requests);
    events.push({ type: "permission", request: { requestId, tool, input, activityId: itemId, reportsResult: true } });
    return answer;
  };
  const ours = (params: unknown): params is Params => Boolean(params) && typeof params === "object" && (params as Params).threadId === threadId;

  const peer = rpcPeer(process, {
    async onRequest(method, params) {
      if (!ours(params)) throw new RpcError(-32602, "unknown thread");
      // A shared run has no native tools; any approval Codex still asks for is refused unseen.
      if (start.nativeTools === "ownbot_only" && method.endsWith("/requestApproval")) return { decision: "decline" };
      if (method === "item/commandExecution/requestApproval") {
        permissionItems.add(String(params.itemId));
        const command = typeof params.command === "string" ? params.command : "";
        const input = { command, cwd: params.cwd, proposedExecpolicyAmendment: params.proposedExecpolicyAmendment,
          networkApprovalContext: params.networkApprovalContext, proposedNetworkPolicyAmendments: params.proposedNetworkPolicyAmendments };
        return { decision: command && await ask(String(params.itemId), "Bash", input) ? "accept" : "decline" };
      }
      if (method === "item/fileChange/requestApproval") {
        permissionItems.add(String(params.itemId));
        const changes = items.get(String(params.itemId))?.changes ?? [];
        let allowed = changes.length > 0;
        for (const { path, diff, kind } of changes) {
          if (typeof path !== "string" || !allowed) { allowed = false; break; }
          allowed = await ask(String(params.itemId), "Edit", { file_path: path, diff, kind });
        }
        return { decision: allowed ? "accept" : "decline" };
      }
      if (method === "item/tool/call") {
        if (operation !== "auto" || (runningTurn && typeof params.turnId === "string" && params.turnId !== runningTurn)) {
          throw new RpcError(-32602, "unknown turn");
        }
        const tool = dynamicTool(params.namespace, params.tool);
        if (!tool) throw new RpcError(-32602, "unknown dynamic tool");
        const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments as Record<string, unknown> : {};
        // Dispatch after earlier text notifications have reached the consumer. The provider can
        // keep streaming while the tool runs, so only the RPC response waits for its result.
        const outcome = await new Promise<ProviderToolResult>((resolve, reject) => {
          const cancel = () => reject(new RpcError(-32602, "turn ended"));
          pendingTools.add(cancel);
          events.push({ type: "dynamic-tool", dispatch: () => {
            pendingTools.delete(cancel);
            Promise.resolve().then(() => start.tools.call(tool.name, args)).then(resolve, reject);
          } });
        });
        return { contentItems: [
          { type: "inputText", text: outcome.text },
          ...(outcome.image ? [{ type: "inputImage", imageUrl: `data:${outcome.image.mimeType};base64,${outcome.image.data}` }] : []),
        ], success: !outcome.error };
      }
      // Questions, elicitations and extra permissions have no OwnBot answer yet: refused.
      throw new RpcError(-32601, "not supported");
    },
    onNotification(method, params) {
      if (!threadId || !ours(params) || !operation) return;
      if (method === "error") {
        if (!runningTurn || params.turnId !== runningTurn) return;
        if (params.willRetry === true && operation === "auto") events.push({ type: "retrying" });
        if (params.willRetry === false) lastTurnError = turnError(params.error);
        return;
      }
      if (method === "turn/started") {
        const id = (params.turn as { id?: string } | undefined)?.id;
        if (id && !runningTurn) {
          runningTurn = id;
          interrupt?.();
        }
        return;
      }
      if (runningTurn && typeof params.turnId === "string" && params.turnId !== runningTurn) return;
      if (method === "thread/compacted") {
        legacyCompaction = true;
        legacyUsage = undefined;
        return;
      }
      if (method === "item/started" || method === "item/completed") {
        const item = params.item as Item | undefined;
        if (!item?.id) return;
        if (item.type === "contextCompaction") {
          if (method === "item/completed" && !compactionItems.has(item.id)) {
            compactionItems.add(item.id);
            events.push(contextCompacted(operation));
            if (legacyUsage) events.push(legacyUsage);
            legacyUsage = undefined;
          }
        } else if (item.type === "reasoning") {
          events.push({ type: method === "item/started" ? "reasoning-start" : "reasoning-end" });
        } else if (item.type === "agentMessage") {
          if (method === "item/completed" && typeof item.id === "string") events.push({ type: "text-end", itemId: item.id });
        } else if (method === "item/started") {
          items.set(item.id, item);
          if (operation === "auto" && item.type === "dynamicToolCall") {
            const tool = dynamicTool(item.namespace, item.tool);
            const args = item.arguments;
            if (tool && args && typeof args === "object" && !Array.isArray(args)) {
              start.tools.onToolStart?.(item.id, tool.name, args as Record<string, unknown>);
            }
          }
          // Commands and patches can announce their item before requesting approval.
          const step = stepOf(item);
          if (step && item.type !== "commandExecution" && item.type !== "fileChange") {
            active.add(item.id);
            events.push({ type: "activity", phase: "started", id: item.id, ...step });
          }
        } else {
          const initial = items.get(item.id);
          items.delete(item.id);
          active.delete(item.id);
          const requests = nativeRequests.get(item.id);
          nativeRequests.delete(item.id);
          if (requests) {
            const failed = item.status !== "completed" || (typeof item.exitCode === "number" && item.exitCode !== 0);
            const content = (typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "")
              || (failed ? "The provider did not complete this tool." : "Completed by the provider.");
            for (const requestId of requests) events.push({ type: "tool-result", requestId, content, failed });
          } else if (!permissionItems.has(item.id) && item.status !== "declined") {
            const step = stepOf({ ...initial, ...item });
            const failed = ["failed", "cancelled"].includes(String(item.status))
              || (typeof item.exitCode === "number" && item.exitCode !== 0) || Boolean(item.error);
            if (step) events.push({ type: "activity", phase: failed ? "failed" : "completed", id: item.id, ...step,
              output: item.aggregatedOutput ?? item.result ?? item.error ?? item.action });
          }
        }
      } else if (method === "item/commandExecution/outputDelta" || method === "item/fileChange/outputDelta") {
        const id = String(params.itemId ?? "");
        const item = items.get(id);
        const step = item && stepOf(item);
        if (step && !permissionItems.has(id) && !active.has(id)) {
          active.add(id);
          events.push({ type: "activity", phase: "started", id, ...step });
        }
      } else if (method === "item/agentMessage/delta") {
        reasoningPart = undefined;
        const itemId = typeof params.itemId === "string" && params.itemId ? params.itemId : undefined;
        events.push({ type: "text", delta: String(params.delta ?? ""), ...(itemId ? { itemId } : {}) });
      } else if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
        // Each summary part starts with its own heading. Separate parts so the headings stay apart.
        const part = `${String(params.itemId ?? "")}:${String(params.summaryIndex ?? params.contentIndex ?? "")}`;
        const delta = String(params.delta ?? "");
        events.push({ type: "reasoning", delta: reasoningPart !== undefined && part !== reasoningPart ? `\n\n${delta}` : delta });
        reasoningPart = part;
      } else if (method === "turn/plan/updated") {
        const plan = providerPlan(params.plan, "step", "status");
        if (plan) events.push(plan);
      } else if (method === "thread/tokenUsage/updated") {
        const tokens = params.tokenUsage as { last?: { inputTokens?: number; outputTokens?: number; totalTokens?: unknown }; modelContextWindow?: unknown } | undefined;
        const last = tokens?.last;
        usage = { model: start.model ?? "codex", inputTokens: last?.inputTokens ?? null, outputTokens: last?.outputTokens ?? null, costUsd: null };
        const sample = contextUsage(last?.totalTokens, tokens?.modelContextWindow);
        if (sample) {
          if (legacyCompaction && compactionItems.size === 0) legacyUsage = sample;
          else events.push(sample);
        }
      } else if (method === "turn/completed") {
        const turn = params.turn as { id?: string; status?: string; error?: unknown } | undefined;
        if (!runningTurn || turn?.id !== runningTurn) return;
        const status = turn?.status;
        if (usage) events.push({ type: "usage", usage });
        if (legacyCompaction && compactionItems.size === 0) {
          events.push(contextCompacted(operation));
          if (legacyUsage) events.push(legacyUsage);
        }
        if (status === "completed" && (operation !== "manual" || legacyCompaction || compactionItems.size > 0)) {
          events.push({ type: "done" });
          events.close();
        } else {
          const completed = turnError(turn.error);
          const cause = completed.cause ?? lastTurnError?.cause;
          const message = completed.message ?? lastTurnError?.message ?? `Codex turn ${status ?? "ended"}`;
          events.fail(cause ? new ProviderTurnError(cause, message) : new Error(message));
        }
      }
    },
  });
  void peer.closed.then((error) => events.fail(error));

  try {
    await peer.request("initialize", {
      clientInfo: { name: "ownbot", title: "OwnBot", version: "1" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    await peer.notify("initialized");
    const settings = {
      ...(start.model ? { model: start.model } : {}),
      cwd: "/workspace", approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: "danger-full-access",
      ...(start.instructions ? { developerInstructions: start.instructions } : {}),
      // Memory is OwnBot's (bot_memories): Codex keeps none of its own, on every turn (start and resume).
      // Codex reports hosted web search as activity. Regular turns follow the provider's search settings.
      // Codex cuts every tool result over its model's default (about 10k tokens) and keeps no full copy.
      // OwnBot dynamic tools cannot declare a larger size, so raise the shared limit.
      config: {
        "features.code_mode.direct_only_tool_namespaces": [...OWNBOT_TOOL_NAMESPACES], "features.memories": false, "features.memory_tool": false,
        tool_output_token_limit: CODEX_TOOL_OUTPUT_TOKEN_LIMIT },
    };
    if (savedThread) {
      try {
        threadId = (await peer.request<{ thread: { id: string } }>("thread/resume", { threadId: savedThread, ...settings })).thread.id;
      } catch (error) {
        if (error instanceof RpcError) throw new CliSessionMissingError();
        throw error;
      }
    } else {
      const nativeOff = start.noTools || start.nativeTools === "ownbot_only";
      const config = nativeOff
        ? (await peer.request<{ config: { mcp_servers?: Record<string, unknown> } }>("config/read", { includeLayers: false })).config
        : undefined;
      threadId = (await peer.request<{ thread: { id: string } }>("thread/start", {
        ...settings,
        // Codex 0.160.1 keeps apply_patch for every model; the read-only sandbox with approvalPolicy
        // never refuses each patch without asking. Shell, image, web, and agent tools are removed.
        ...(nativeOff ? {
          ephemeral: true,
          sandbox: "read-only",
          approvalPolicy: "never",
          config: {
            ...(!start.noTools ? settings.config : {}),
            web_search: "disabled",
            features: {
              shell_tool: false, unified_exec: false, apply_patch_freeform: false, web_search: false, standalone_web_search: false,
              apps: false, plugins: false, hooks: false, image_generation: false, memories: false, memory_tool: false,
              view_image: false, goals: false,
            },
            agents: { enabled: false },
            mcp_servers: Object.fromEntries(Object.keys(config?.mcp_servers ?? {}).map((name) => [name, { enabled: false }])),
          },
        } : {}),
        dynamicTools,
      })).thread.id;
    }
  } catch (error) {
    process.kill();
    throw error;
  }

  async function* run(signal: AbortSignal, text?: string): AsyncGenerator<ProviderEvent> {
    signal.throwIfAborted();
    events = eventQueue<CodexEvent>();
    operation = text === undefined ? "manual" : "auto";
    compactionItems.clear();
    legacyCompaction = false;
    legacyUsage = undefined;
    usage = undefined;
    lastTurnError = undefined;
    items.clear();
    nativeRequests.clear();
    permissionItems.clear();
    active.clear();
    events.push({ type: "session", sessionId: `${threadId!}:${toolsKey}` });
    const cancel = () => {
      if (runningTurn) void peer.request("turn/interrupt", { threadId, turnId: runningTurn }).catch(() => {});
      answers.denyAll();
    };
    interrupt = () => { if (signal.aborted) cancel(); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (text === undefined) await peer.request("thread/compact/start", { threadId });
      else {
        reasoningPart = undefined;
        runningTurn = (await peer.request<{ turn: { id: string } }>("turn/start", {
          threadId, input: [{ type: "text", text, text_elements: [] }],
          ...(start.model ? { model: start.model } : {}),
          ...(start.thinkingLevel ? { effort: start.thinkingLevel } : {}),
        })).turn.id;
        interrupt();
      }
      for await (const event of events.drain()) {
        if (event.type === "dynamic-tool") event.dispatch();
        else yield event;
      }
    } finally {
      for (const cancel of pendingTools) cancel();
      pendingTools.clear();
      operation = undefined;
      runningTurn = undefined;
      interrupt = undefined;
      signal.removeEventListener("abort", cancel);
    }
  }
  return {
    turn: ({ text, signal }) => run(signal, text),
    compact: (signal) => run(signal),
    async steer(text) {
      const expectedTurnId = runningTurn;
      if (!expectedTurnId || operation !== "auto") return false;
      try {
        await peer.request("turn/steer", { threadId, expectedTurnId, input: [{ type: "text", text, text_elements: [] }] });
        return true;
      } catch {
        return false;
      }
    },
    async answerPermission(requestId, allowed) {
      answers.answer(requestId, allowed);
    },
    async close() {
      answers.denyAll();
      process.kill();
      stop();
      await peer.closed;
    },
  };
};
