import { AgentStdioError, SandboxRequestError, AGENT_CLI_ARG_MAX_CHARS, CliSessionMissingError, OWNBOT_TOOL_NAMESPACES, contextCompacted, contextUsage, readContextUsage, type ProviderEvent, type ProviderProcess, type ProviderSessionFactory, type ThinkingLevel } from "@ownbot/adapter-kit";
import { isOwnBotMcpTool, streamedRichUiTool } from "../provider-mcp.ts";
import { jsonLines } from "./json-rpc.ts";
import { eventQueue, permissionAnswers } from "./queue.ts";

/** OwnBot's Pi extension in the agent computer image (apps/agent-computer/src/pi-extension.ts). */
const EXTENSION = "/opt/ownbot/apps/agent-computer/src/pi-extension.ts";
/** The confirm title of the extension's permission requests (pi-extension.ts PERMISSION_TITLE). */
const PERMISSION_TITLE = "ownbot.permission";
/** Pi's sessions of every bot, in the provider's home volume (one folder, so a file name is the id). */
const SESSION_DIR = "/opt/ownbot/provider-home/.pi/ownbot-sessions";
const SHARED_TOOLS = OWNBOT_TOOL_NAMESPACES.map((name) => `mcp__${name}__*`).join(",");

/** The id OwnBot saves for a Pi session file: its name without .jsonl, "." as ":" (ids have no dot). */
export function piSessionId(file: string): string | undefined {
  if (!file.startsWith(`${SESSION_DIR}/`) || !file.endsWith(".jsonl")) return undefined;
  const name = file.slice(SESSION_DIR.length + 1, -".jsonl".length);
  return /^[a-zA-Z0-9_.-]{1,150}$/.test(name) ? name.replaceAll(".", ":") : undefined;
}
const sessionFile = (id: string) => /^[a-zA-Z0-9_:-]{1,150}$/.test(id) ? `${SESSION_DIR}/${id.replaceAll(":", ".")}.jsonl` : undefined;

const THINKING: Record<ThinkingLevel, string> = {
  none: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh",
};

/** Pi's workspace tools use the same policy names as the other CLI adapters. */
function nativeOf(tool: string, input: Record<string, unknown>): { tool: string; input: Record<string, unknown> } {
  const path = typeof input.path === "string" ? input.path : ".";
  switch (tool) {
    case "bash": return { tool: "Bash", input: { command: input.command } };
    case "read": return { tool: "Read", input: { file_path: path } };
    case "edit": return { tool: "Edit", input: { file_path: path } };
    case "write": return { tool: "Write", input: { file_path: path } };
    case "grep": return { tool: "Grep", input: { path } };
    case "find": case "ls": return { tool: "Glob", input: { path } };
    default: return { tool, input };
  }
}

type PiRecord = Record<string, unknown> & { type: string };
type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };

/** Pi's RPC records over its stdio (Pi v1.1.0, docs/rpc.md): commands with ids, responses, events. */
function piPeer(process: ProviderProcess, onEvent: (record: PiRecord) => void) {
  const pending = new Map<string, { resolve(data: Record<string, unknown>): void; reject(error: Error): void }>();
  let next = 0;
  const send = (record: object) => process.write(`${JSON.stringify(record)}\n`);
  let failure: Error | undefined;
  const closed = (async () => {
    try {
      for await (const raw of jsonLines(process.stdout)) {
        if (!raw || typeof raw !== "object" || typeof (raw as PiRecord).type !== "string") continue;
        const record = raw as PiRecord;
        if (record.type !== "response") { onEvent(record); continue; }
        const waiter = typeof record.id === "string" ? pending.get(record.id) : undefined;
        if (!waiter) continue;
        pending.delete(record.id as string);
        if (record.success === true) waiter.resolve(record.data && typeof record.data === "object" ? record.data as Record<string, unknown> : {});
        else waiter.reject(new Error(typeof record.error === "string" ? record.error.slice(0, 500) : "Pi refused the command"));
      }
    } catch (error) {
      if (error instanceof Error) failure = error;
    }
    failure ??= new Error("Pi exited");
    for (const waiter of pending.values()) waiter.reject(failure);
    pending.clear();
    return failure;
  })();
  return {
    send,
    closed,
    request(command: Record<string, unknown>): Promise<Record<string, unknown>> {
      if (failure) return Promise.reject(failure);
      const id = `ownbot-${++next}`;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        send({ ...command, id }).catch((error: unknown) => { pending.delete(id); reject(error instanceof Error ? error : new Error("Pi write failed")); });
      });
    },
  };
}

/**
 * Pi in RPC mode, started in the
 * bot's agent computer with OwnBot's extension: OwnBot's tools through the computer's relay, each
 * other tool asked as an RPC confirm and governed here. The session id is Pi's session file, loaded
 * again with switch_session. A key-only provider that runs on Pi (`provider`) names its models
 * without the provider, so they are looked up there.
 */
export function piSession(options: { provider?: string } = {}): ProviderSessionFactory {
  return async (start) => {
    const answers = permissionAnswers(false);
    const model = start.model && options.provider && !start.model.includes("/") ? `${options.provider}/${start.model}` : start.model;
    const combined = [start.instructions, start.skillInstructions].filter(Boolean).join("\n\n");
    // Keep the bot's system prompt in argv and send an oversized skill catalog over RPC.
    const skillPrompt = combined.length > AGENT_CLI_ARG_MAX_CHARS ? start.skillInstructions : undefined;
    const systemPrompt = skillPrompt ? start.instructions : combined;
    const launchArgs = [
      "--mode", "rpc", "--no-extensions", "--no-approve", "--extension", EXTENSION,
      ...(start.noTools ? ["--no-tools", "--no-session", "--no-mcp"]
        : ["--extension", "builtin:mcp", ...(start.hostShared
          ? ["--no-session", "--tools", SHARED_TOOLS]
          : ["--session-dir", SESSION_DIR, ...(start.nativeTools === "ownbot_only" ? ["--tools", SHARED_TOOLS] : [])])]),
      ...(model ? ["--model", model] : []),
      ...(start.thinkingLevel ? ["--thinking", THINKING[start.thinkingLevel]] : []),
      ...(systemPrompt ? ["--append-system-prompt", systemPrompt] : []),
    ];
    const process = await start.launch(launchArgs, start.signal, { relay: !start.noTools });
    let events = eventQueue<ProviderEvent>();
    let usage: Usage | undefined;
    let sequence = 0;
    let settled: (() => void) | undefined;
    let compactionTrigger: "manual" | "auto" | undefined;
    let manual = false;
    const requested = new Map<string, string>();
    const active = new Map<string, { tool: string; input: unknown }>();
    const richBlocks = new Map<number, { callKey: string; tool: string }>();

    const peer = piPeer(process, (record) => {
      switch (record.type) {
        case "message_update": {
          const update = record.assistantMessageEvent as { type?: string; delta?: unknown; id?: unknown; toolName?: unknown; contentIndex?: number } | undefined;
          if (!update) break;
          const { type, delta, id, toolName, contentIndex } = update;
          if (type === "text_delta" && typeof delta === "string") events.push({ type: "text", delta });
          else if (type === "thinking_delta" && typeof delta === "string") events.push({ type: "reasoning", delta });
          else if (!manual && typeof contentIndex === "number") {
            if (type === "toolcall_start" && typeof id === "string" && typeof toolName === "string" && richBlocks.size < 4) {
              const tool = streamedRichUiTool(toolName, start.tools.list);
              if (!tool) break;
              richBlocks.set(contentIndex, { callKey: id, tool });
              events.push({ type: "tool-arguments", callKey: id, tool, delta: "" });
            } else if (type === "toolcall_delta" && typeof delta === "string") {
              const block = richBlocks.get(contentIndex);
              if (block) events.push({ type: "tool-arguments", ...block, delta });
            } else if (type === "toolcall_end") richBlocks.delete(contentIndex);
          }
          break;
        }
        case "message_end": {
          const message = record.message as { role?: string; usage?: Usage; stopReason?: string; errorMessage?: string } | undefined;
          if (message?.role !== "assistant") break;
          for (const block of richBlocks.values()) events.push({ type: "tool-arguments", ...block, delta: "", discarded: true });
          richBlocks.clear();
          if (message.usage) usage = message.usage;
          if (message.stopReason === "error") events.fail(new Error(message.errorMessage?.slice(0, 500) ?? "Pi failed"));
          break;
        }
        case "tool_execution_start":
        case "tool_execution_end": {
          const id = record.toolCallId;
          if (typeof id !== "string") break;
          const previous = active.get(id);
          const tool = typeof record.toolName === "string" ? record.toolName : previous?.tool;
          if (!tool) break;
          if (isOwnBotMcpTool(tool)) {
            const rich = streamedRichUiTool(tool, start.tools.list);
            if (rich && record.type === "tool_execution_end") events.push({ type: "tool-arguments", callKey: id, tool: rich, delta: "", discarded: true });
            break;
          }
          const requestId = requested.get(id);
          const done = record.type === "tool_execution_end";
          if (requestId) {
            if (done) events.push({ type: "tool-result", requestId, failed: record.isError === true, content: JSON.stringify(record.result ?? "") });
            break;
          }
          const input = record.args ?? previous?.input;
          if (done) active.delete(id);
          else active.set(id, { tool, input });
          events.push({ type: "activity", id, tool, input, phase: !done ? "started" : record.isError === true ? "failed" : "completed", output: record.result });
          break;
        }
        case "extension_ui_request": {
          const id = typeof record.id === "string" ? record.id : undefined;
          if (!id || !["confirm", "select", "input", "editor"].includes(String(record.method))) break;
          if (start.hostShared || start.nativeTools === "ownbot_only" || record.method !== "confirm" || record.title !== PERMISSION_TITLE) {
            void peer.send({ type: "extension_ui_response", id, cancelled: true }).catch(() => {});
            break;
          }
          let asked: { tool?: unknown; input?: unknown; toolCallId?: unknown } = {};
          try { asked = JSON.parse(String(record.message)) as typeof asked; } catch { /* refused below */ }
          const input = asked.input && typeof asked.input === "object" ? asked.input as Record<string, unknown> : {};
          const requestId = `pi-${++sequence}`;
          const activityId = typeof asked.toolCallId === "string" ? asked.toolCallId : undefined;
          if (activityId) requested.set(activityId, requestId);
          const answer = answers.wait(requestId, start.signal);
          events.push({ type: "permission", request: {
            requestId, ...nativeOf(String(asked.tool ?? ""), input),
            ...(activityId ? { activityId, reportsResult: true } : {}),
          } });
          void answer.then((confirmed) => peer.send({ type: "extension_ui_response", id, confirmed })).catch(() => {});
          break;
        }
        case "agent_settled":
          settled?.();
          break;
        case "compaction_start":
          compactionTrigger = record.reason === "manual" ? "manual"
            : record.reason === "threshold" || record.reason === "overflow" ? "auto" : undefined;
          break;
        case "compaction_end": {
          const result = record.result as { tokensBefore?: unknown } | null | undefined;
          if (!manual && result && record.aborted !== true) events.push(contextCompacted(compactionTrigger, result.tokensBefore));
          compactionTrigger = undefined;
          break;
        }
      }
    });
    void peer.closed.then((error) => events.fail(error));

    try {
      if (start.sessionId && !start.hostShared) {
        const sessionPath = sessionFile(start.sessionId);
        if (!sessionPath) throw new CliSessionMissingError();
        // Pi can resolve unqualified manual model names during launch. Capture that selection
        // before switching to a session, which restores its previous model and thinking level.
        let selection: { provider: string; modelId: string } | undefined;
        if (model) {
          const separator = model.indexOf("/");
          if (separator > 0) {
            selection = { provider: model.slice(0, separator), modelId: model.slice(separator + 1) };
          } else {
            const { model: resolved } = await peer.request({ type: "get_state" }).catch((error: unknown) => {
              if (error instanceof AgentStdioError || error instanceof SandboxRequestError) throw error;
              return { model: undefined };
            });
            const active = resolved as { id?: unknown; provider?: unknown } | undefined;
            if (typeof active?.id !== "string" || typeof active.provider !== "string") throw new Error("Pi could not resolve the selected model");
            selection = { provider: active.provider, modelId: active.id };
          }
        }
        const loaded = await peer.request({ type: "switch_session", sessionPath }).catch((error: unknown) => {
          if (error instanceof AgentStdioError || error instanceof SandboxRequestError) throw error;
          return { cancelled: true };
        });
        if (loaded.cancelled === true) throw new CliSessionMissingError();
        try {
          if (selection) await peer.request({ type: "set_model", ...selection });
          if (start.thinkingLevel) await peer.request({ type: "set_thinking_level", level: THINKING[start.thinkingLevel] });
        } catch (error) {
          if (error instanceof AgentStdioError || error instanceof SandboxRequestError) throw error;
          throw new Error("Pi could not apply the selected model or effort");
        }
      }
    } catch (error) {
      process.kill();
      throw error;
    }

    async function* occupancy(signal: AbortSignal): AsyncGenerator<ProviderEvent> {
      const stats = await readContextUsage(peer.request({ type: "get_session_stats" }), signal);
      const usage = stats?.contextUsage as { tokens?: unknown; contextWindow?: unknown } | null | undefined;
      const sample = contextUsage(usage?.tokens, usage?.contextWindow);
      if (sample) yield sample;
    }

    return {
      async *compact(signal) {
        signal.throwIfAborted();
        manual = true;
        const abort = () => { void peer.request({ type: "abort" }).catch(() => {}); };
        signal.addEventListener("abort", abort, { once: true });
        try {
          const result = await peer.request({ type: "compact" });
          signal.throwIfAborted();
          yield contextCompacted("manual", result.tokensBefore);
          yield* occupancy(signal);
          yield { type: "done" };
        } finally {
          manual = false;
          signal.removeEventListener("abort", abort);
        }
      },
      async *turn({ text, signal }) {
        events = eventQueue<ProviderEvent>();
        richBlocks.clear();
        requested.clear();
        active.clear();
        usage = undefined;
        compactionTrigger = undefined;
        const abort = () => { void peer.request({ type: "abort" }).catch(() => {}); answers.denyAll(); };
        signal.addEventListener("abort", abort, { once: true });
        const ran = (async () => {
          const done = new Promise<void>((resolve) => { settled = resolve; });
          const accepted = await peer.request({ type: "prompt", message: skillPrompt ? `${skillPrompt}\n\n${text}` : text });
          if (accepted.disposition !== "handled") await done;
          if (signal.aborted) throw new Error("Pi turn aborted");
          // The session file exists once Pi wrote the first message: it is the id to resume.
          const state = await peer.request({ type: "get_state" });
          const sessionId = typeof state.sessionFile === "string" ? piSessionId(state.sessionFile) : undefined;
          if (sessionId) events.push({ type: "session", sessionId });
          // Set by the event handler while the turn ran (TypeScript cannot see that).
          const reported = usage as Usage | undefined;
          if (reported) {
            const inputTokens = (reported.input ?? 0) + (reported.cacheRead ?? 0) + (reported.cacheWrite ?? 0);
            events.push({ type: "usage", usage: { model: model ?? "pi", inputTokens, outputTokens: reported.output ?? 0, costUsd: reported.cost?.total ?? null } });
          }
          for await (const sample of occupancy(signal)) events.push(sample);
          events.push({ type: "done" });
          events.close();
        })().catch((error: unknown) => events.fail(error));
        try {
          yield* events.drain();
        } finally {
          signal.removeEventListener("abort", abort);
          settled = undefined;
          await ran;
        }
      },
      async steer(text) {
        // A turn runs while its settle callback is set.
        if (!settled) return false;
        try {
          await peer.request({ type: "steer", message: text });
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
        await process.end().catch(() => {});
        process.kill();
        await process.exited;
        await peer.closed;
      },
    };
  };
}
