import { type CanUseTool, type Options, type SDKMessage, type SDKUserMessage, query } from "@anthropic-ai/claude-agent-sdk";
import { isDeepStrictEqual } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { hasProviderMcpTool, isOwnBotMcpTool, listedProviderMcpTool, providerMcpFailure, providerMcpResult, streamedRichUiTool } from "../provider-mcp.ts";
import { AgentStdioError, ProviderTurnError, CLAUDE_QUESTION_TOOL, CLAUDE_TODO_TOOL, CLAUDE_SKILLS_PATH, CLAUDE_SKILL_PLUGIN_NAME, CLI_APPROVAL_WAIT_SECONDS, CliSessionMissingError, OWNBOT_TOOL_NAMESPACES, contextCompacted, contextUsage, providerPlan, ownBotToolNamespace, readContextUsage, type OwnBotToolNamespace, type ProviderEvent, type ProviderSession, type ProviderSessionFactory, type ProviderTools } from "@ownbot/adapter-kit";
import type { ThinkingLevel } from "@ownbot/adapter-kit";
import { answerClaudeQuestion } from "./claude-question.ts";
import { eventQueue, permissionAnswers } from "./queue.ts";
import { spawnedProvider } from "./spawned.ts";

/** The locked CLI in the agent computer; native, so the SDK passes only its flags (no node wrapper). */
const CLAUDE_EXECUTABLE = "/opt/ownbot/provider-runtime/claude";

const EFFORT: Record<ThinkingLevel, "low" | "medium" | "high" | "xhigh"> = {
  none: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh",
};

const MCP_STREAM_WAIT_MS = 1_000;

function positiveCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function assistantFailure(error: unknown): ProviderTurnError["cause"] | undefined {
  switch (error) {
    case "authentication_failed": return "signIn";
    case "billing_error": return "limit";
    case "rate_limit": return "rateLimit";
    case "overloaded":
    case "server_error": return "unavailable";
    default: return undefined;
  }
}

/**
 * Claude Code tools a bot never sees (a deny rule removes them from the model's context):
 * - its own scheduling, which would run inside the computer where the person cannot see or stop it;
 *   schedules belong to OwnBot's schedule tools;
 * - tools that duplicate an OwnBot feature (other Claude sessions, background agent fleets);
 * - tools and agents for the Claude Code app itself (review panel, claude.ai Design, phone push,
 *   its status line and CLI help).
 */
const CLAUDE_HIDDEN_TOOLS = [
  "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger",
  "Skill(schedule)", "Skill(loop)", "Skill(routines)", "Skill(workflow-authoring)",
  "ListAgents", "Workflow",
  "ReportFindings", "DesignSync", "PushNotification",
  "Agent(statusline-setup)", "Agent(claude-code-guide)", "Agent(claude)",
] as const;
const hiddenTools = new Set<string>(CLAUDE_HIDDEN_TOOLS);

function hiddenClaudeTool(tool: string, input: unknown): boolean {
  if (hiddenTools.has(tool)) return true;
  if (!input || typeof input !== "object") return false;
  const args = input as Record<string, unknown>;
  const selector = tool === "Skill" ? args.skill : tool === "Agent" || tool === "Task" ? args.subagent_type : undefined;
  return typeof selector === "string" && hiddenTools.has(`${tool === "Task" ? "Agent" : tool}(${selector})`);
}

/** The SDK sends MCP requests on the control channel, which has no tool_use id.
 * These signals only order delivery. The runner matches rich UI calls by their complete arguments.
 */
function mcpToolStarts(signal: AbortSignal) {
  const available = new Map<string, number>();
  const waiting = new Map<string, Set<() => void>>();
  return {
    arrive(name: string) {
      const next = waiting.get(name)?.values().next().value;
      if (next) next();
      else available.set(name, (available.get(name) ?? 0) + 1);
    },
    async wait(name: string) {
      signal.throwIfAborted();
      const count = available.get(name) ?? 0;
      if (count) {
        if (count === 1) available.delete(name);
        else available.set(name, count - 1);
        return;
      }
      await new Promise<void>((resolve) => {
        const requests = waiting.get(name) ?? new Set<() => void>();
        const done = () => {
          clearTimeout(timeout);
          signal.removeEventListener("abort", done);
          requests.delete(done);
          if (!requests.size) waiting.delete(name);
          resolve();
        };
        const timeout = setTimeout(done, MCP_STREAM_WAIT_MS);
        requests.add(done);
        waiting.set(name, requests);
        signal.addEventListener("abort", done, { once: true });
      });
      signal.throwIfAborted();
    },
  };
}

function ownbotServer(namespace: OwnBotToolNamespace, tools: ProviderTools, waitForStart: (name: string) => Promise<void>): McpServer {
  const server = new McpServer({ name: namespace, version: "1" }, { capabilities: { tools: {} } });
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.list.filter(({ name }) => ownBotToolNamespace(name) === namespace)
      .map((tool) => listedProviderMcpTool({ ...tool, inputSchema: { ...tool.inputSchema, type: "object" } })),
  }));
  server.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (!hasProviderMcpTool(namespace, params.name, tools.list)) return providerMcpFailure("Tool unavailable.");
    await waitForStart(`mcp__${namespace}__${params.name}`);
    return providerMcpResult(await tools.call(params.name, params.arguments));
  });
  return server;
}

/**
 * Claude Code through the Agent SDK:
 * the SDK runs in the worker and spawns the locked `claude` in the bot's agent computer.
 * PreToolUse and canUseTool share one governed decision per call. Native questions use their own
 * input flow, and the MCP bridge checks its own tool calls. Settings files are never loaded.
 */
export const claudeSession: ProviderSessionFactory = async (start) => {
  const answers = permissionAnswers<{ allowed: boolean; denialMessage?: string }>({ allowed: false });
  const abort = new AbortController();
  start.signal.addEventListener("abort", () => abort.abort(), { once: true });
  let sequence = 0;
  let pushSteer: ((text: string) => void) | undefined;
  const session = {
    async *turn({ text, signal }, manual = false): AsyncGenerator<ProviderEvent> {
      signal.throwIfAborted();
      const stop = () => abort.abort();
      signal.addEventListener("abort", stop, { once: true });
      const events = eventQueue<ProviderEvent | { type: "mcp-tool-start"; name: string }>();
      const turnFinished = new AbortController();
      const mcpStarts = mcpToolStarts(AbortSignal.any([signal, abort.signal, turnFinished.signal]));
      const seenMcpStarts = new Set<string>();
      const richBlocks = new Map<number, { callKey: string; tool: string; name: string }>();
      const requested = new Map<string, string>();
      const nativePermissions = new Map<string, { tool: string; input: unknown; cwd?: string; answer: ReturnType<typeof answers.wait> }>();
      const tools = new Map<string, { tool: string; input: unknown }>();
      let release!: () => void;
      const finished = new Promise<void>((resolve) => { release = resolve; });
      // Streaming input stays open until the result: permission and MCP answers travel on stdin, and
      // a steered message joins the running turn at its next step.
      const steered = eventQueue<string>();
      void finished.then(() => steered.close());
      pushSteer = (message) => steered.push(message);
      async function* prompt(): AsyncGenerator<SDKUserMessage> {
        yield { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
        for await (const message of steered.drain()) {
          yield { type: "user", message: { role: "user", content: message }, parent_tool_use_id: null, priority: "next" };
        }
      }
      const permission = async (tool: string, input: unknown, id: string, requestSignal: AbortSignal, cwd?: string) => {
        const stop = AbortSignal.any([requestSignal, signal, abort.signal, turnFinished.signal]);
        if (stop.aborted || start.noTools || start.hostShared || start.nativeTools === "ownbot_only" || manual || hiddenClaudeTool(tool, input)) return { allowed: false };
        const existing = nativePermissions.get(id);
        // The SDK may ask after PreToolUse. Reuse the same decision only for the exact call.
        if (existing) {
          return existing.tool === tool && (cwd === undefined || existing.cwd === cwd) && isDeepStrictEqual(input, existing.input)
            ? existing.answer : { allowed: false };
        }
        const requestId = `claude-${++sequence}`;
        const answer = answers.wait(requestId, stop);
        nativePermissions.set(id, { tool, input, cwd, answer });
        requested.set(id, requestId);
        events.push({ type: "permission", request: { requestId, tool, input, cwd: cwd ?? "", activityId: id, reportsResult: true } });
        return answer;
      };
      const canUseTool: CanUseTool = async (toolName, input, { signal: toolSignal, toolUseID }) => {
        if (isOwnBotMcpTool(toolName)) return { behavior: "allow", updatedInput: input };
        if (start.hostShared) return { behavior: "deny", message: "Native tools are unavailable on this shared provider account." };
        if (toolName === CLAUDE_QUESTION_TOOL) {
          if (manual || start.noTools) return { behavior: "deny", message: "Questions are unavailable in this turn." };
          const questionSignal = AbortSignal.any([toolSignal, signal, abort.signal, turnFinished.signal]);
          return answerClaudeQuestion(input, questionSignal, (questions) => new Promise((resolve) => {
            const cancel = () => resolve(undefined);
            questionSignal.addEventListener("abort", cancel, { once: true });
            events.push({ type: "question", questions, signal: questionSignal, respond(result) {
              questionSignal.removeEventListener("abort", cancel);
              resolve(result);
            } });
          }));
        }
        const { allowed, denialMessage } = await permission(toolName, input, toolUseID, toolSignal).catch(() => ({ allowed: false, denialMessage: undefined }));
        return allowed && !toolSignal.aborted && !signal.aborted && !abort.signal.aborted
          ? { behavior: "allow", updatedInput: input }
          : { behavior: "deny", message: denialMessage ?? "The person or a rule did not allow this." };
      };
      const blocked = new Set<string>();
      const skills = start.noTools || start.hostShared || start.nativeTools === "ownbot_only" ? [] : (start.pluginSkillSlugs ?? []).map((slug) => `${CLAUDE_SKILL_PLUGIN_NAME}:${slug}`);
      let processFailure: unknown;
      const options: Options = {
        abortController: abort,
        pathToClaudeCodeExecutable: CLAUDE_EXECUTABLE,
        spawnClaudeCodeProcess: ({ args }) => spawnedProvider(start.launch, args, start.signal, (error) => {
          if (!(error instanceof AgentStdioError && error.reason === "process_exited")) processFailure ??= error;
        }),
        settingSources: [],
        strictMcpConfig: true,
        skills,
        ...(skills.length ? { plugins: [{ type: "local", path: CLAUDE_SKILLS_PATH }] } : {}),
        permissionMode: "default",
        includePartialMessages: true,
        canUseTool,
        ...(start.hostShared ? { tools: [], persistSession: false }
          : start.nativeTools === "ownbot_only" ? { tools: [CLAUDE_QUESTION_TOOL] } : {}),
        ...(start.noTools ? { tools: [], persistSession: false } : {
          disallowedTools: [...CLAUDE_HIDDEN_TOOLS],
          hooks: { PreToolUse: [{ timeout: CLI_APPROVAL_WAIT_SECONDS + 30, hooks: [async (input, _id, { signal: hookSignal }) => {
            if (input.hook_event_name !== "PreToolUse" || isOwnBotMcpTool(input.tool_name) || input.tool_name === CLAUDE_QUESTION_TOOL) return {};
            const { tool_use_id: id, tool_name: tool, tool_input: args } = input;
            const { allowed, denialMessage } = await permission(tool, args, id, hookSignal, input.cwd).catch(() => ({ allowed: false, denialMessage: undefined }));
            if (allowed && !signal.aborted && !hookSignal.aborted && !abort.signal.aborted) return {};
            const refusal = denialMessage ?? "OwnBot policy did not allow this tool.";
            blocked.add(id);
            if (!requested.has(id)) events.push({ type: "activity", phase: "blocked", id, tool, input: args, output: refusal });
            return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: refusal } };
          }] }] },
          mcpServers: Object.fromEntries(OWNBOT_TOOL_NAMESPACES
            .filter((namespace) => namespace === "ownbot" || start.tools.list.some(({ name }) => ownBotToolNamespace(name) === namespace))
            .map((name) => [name, { type: "sdk", name, instance: ownbotServer(name, start.tools, mcpStarts.wait) }])),
        }),
        systemPrompt: start.instructions
          ? { type: "preset", preset: "claude_code", append: start.instructions }
          : { type: "preset", preset: "claude_code" },
        ...(start.model ? { model: start.model } : {}),
        ...(start.thinkingLevel ? { effort: EFFORT[start.thinkingLevel] } : {}),
        // Adaptive thinking omits the thinking text unless asked: the chat showed an empty "Thought for…".
        thinking: { type: "adaptive", display: "summarized" },
        ...(start.sessionId && !start.hostShared ? { resume: start.sessionId } : {}),
      };
      const pump = (async () => {
        try {
          const activeQuery = query({ prompt: prompt(), options });
          let boundary = false;
          let mainId: string | undefined;
          let failureCause: ProviderTurnError["cause"] | undefined;
          let lastMainUsage: { model: string; tokens: number } | undefined;
          for await (const message of activeQuery as AsyncIterable<SDKMessage>) {
            if (message.type === "system" && message.subtype === "init") {
              events.push({ type: "session", sessionId: message.session_id });
            } else if (message.type === "system" && message.subtype === "api_retry") {
              if (!manual && (!("parent_tool_use_id" in message) || message.parent_tool_use_id == null)) {
                failureCause = undefined;
                const attempt = positiveCount(message.attempt);
                const maxAttempts = positiveCount(message.max_retries);
                events.push({ type: "retrying", ...(attempt === undefined ? {} : { attempt }),
                  ...(maxAttempts === undefined ? {} : { maxAttempts }) });
              }
            } else if (message.type === "system" && message.subtype === "compact_boundary") {
              const { trigger, pre_tokens, post_tokens } = message.compact_metadata;
              boundary = true;
              mainId = undefined;
              lastMainUsage = undefined;
              events.push(contextCompacted(trigger, pre_tokens, post_tokens));
            } else if (message.type === "stream_event" && message.parent_tool_use_id === null) {
              const event = message.event;
              if (!manual && event.type === "content_block_delta" && event.delta.type === "text_delta") events.push({ type: "text", delta: event.delta.text });
              else if (!manual && event.type === "content_block_delta" && event.delta.type === "thinking_delta") events.push({ type: "reasoning", delta: event.delta.thinking });
              else if (!manual && event.type === "content_block_delta" && event.delta.type === "input_json_delta") {
                const block = richBlocks.get(event.index);
                if (block) events.push({ type: "tool-arguments", callKey: block.callKey, tool: block.tool, delta: event.delta.partial_json });
              } else if (event.type === "content_block_stop") {
                const block = richBlocks.get(event.index);
                if (block) {
                  richBlocks.delete(event.index);
                  events.push({ type: "mcp-tool-start", name: block.name });
                }
              } else if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
                const { id, name } = event.content_block;
                if (isOwnBotMcpTool(name) && !seenMcpStarts.has(id)) {
                  seenMcpStarts.add(id);
                  const tool = !manual && streamedRichUiTool(name, start.tools.list);
                  if (tool && richBlocks.size < 4) {
                    richBlocks.set(event.index, { callKey: id, tool, name });
                    events.push({ type: "tool-arguments", callKey: id, tool, delta: "" });
                  } else events.push({ type: "mcp-tool-start", name });
                }
              } else if (event.type === "message_stop") {
                for (const block of richBlocks.values()) {
                  events.push({ type: "tool-arguments", callKey: block.callKey, tool: block.tool, delta: "", discarded: true });
                  events.push({ type: "mcp-tool-start", name: block.name });
                }
                richBlocks.clear();
              }
            } else if (message.type === "assistant" && message.parent_tool_use_id === null) {
              failureCause = assistantFailure("error" in message ? message.error : undefined);
              const { id, model, usage } = message.message;
              if (id !== mainId) lastMainUsage = undefined;
              mainId = id;
              if (usage) {
                const counts = [usage.input_tokens, usage.output_tokens, usage.cache_creation_input_tokens ?? 0, usage.cache_read_input_tokens ?? 0];
                if (counts.every((value) => Number.isFinite(value) && value >= 0)) {
                  lastMainUsage = { model, tokens: counts.reduce((sum, value) => sum + value, 0) };
                }
              }
              for (const block of message.message.content) {
                if (block.type !== "tool_use" || isOwnBotMcpTool(block.name) || block.name === CLAUDE_QUESTION_TOOL || tools.has(block.id)) continue;
                const step = { tool: block.name, input: block.input };
                tools.set(block.id, step);
                if (!requested.has(block.id) && !blocked.has(block.id)) events.push({ type: "activity", phase: "started", id: block.id, ...step });
                // TodoWrite holds the whole todo list: show it as the run's plan too.
                const plan = block.name === CLAUDE_TODO_TOOL ? providerPlan((block.input as { todos?: unknown } | undefined)?.todos, "content", "status") : undefined;
                if (plan) events.push(plan);
              }
            } else if (message.type === "user" && message.parent_tool_use_id === null && Array.isArray(message.message.content)) {
              for (const block of message.message.content) {
                if (block.type !== "tool_result") continue;
                const id = block.tool_use_id;
                const step = tools.get(id);
                const requestId = requested.get(id);
                const failed = block.is_error === true;
                if (failed && seenMcpStarts.has(id)) events.push({ type: "tool-arguments", callKey: id, tool: "", delta: "", discarded: true });
                if (requestId) events.push({ type: "tool-result", requestId, failed, content: typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "") });
                else if (step && !blocked.has(id)) events.push({ type: "activity", phase: failed ? "failed" : "completed", id, ...step, output: block.content });
                tools.delete(id);
              }
            } else if (message.type === "result") {
              pushSteer = undefined;
              // A resumed session Claude no longer has: nothing else is shown, so the runtime can replace it.
              if (start.sessionId && message.subtype === "error_during_execution"
                && message.errors.some((error) => /no conversation found/i.test(error))) {
                release();
                throw new CliSessionMissingError();
              }
              const model = Object.keys(message.modelUsage ?? {})[0] ?? start.model ?? "claude";
              const { input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens } = message.usage;
              const promptCounts = [input_tokens, cache_creation_input_tokens, cache_read_input_tokens];
              const inputTokens = promptCounts.every((count) => count == null)
                ? null
                : promptCounts.reduce<number>((total, count) => total + (count ?? 0), 0);
              events.push({ type: "usage", usage: {
                model, inputTokens, outputTokens: output_tokens ?? null,
                costUsd: message.total_cost_usd ?? null,
              } });
              const summary = await readContextUsage(activeQuery.getContextUsage({ detail: "summary" }), signal);
              const sample = contextUsage(summary?.totalTokens, summary?.rawMaxTokens)
                ?? (lastMainUsage && contextUsage(lastMainUsage.tokens, message.modelUsage?.[lastMainUsage.model]?.contextWindow));
              if (sample) events.push(sample);
              if (message.subtype !== "success" || message.is_error) {
                release();
                // Its cause goes to the (redacted) worker log; the client gets a fixed message.
                const cause = message.subtype === "success" ? message.result : message.errors.join("; ");
                const detail = `Claude reported an error (${message.subtype}): ${cause.slice(0, 500)}`;
                const typed = assistantFailure("error" in message ? message.error : undefined) ?? failureCause;
                throw typed ? new ProviderTurnError(typed, detail) : new Error(detail);
              }
              if (manual && !boundary) throw new Error("Claude did not confirm context compaction");
              events.push({ type: "done" });
              release();
            }
          }
          if (processFailure !== undefined) throw processFailure;
          events.close();
        } catch (error) {
          events.fail(processFailure ?? error);
        } finally {
          turnFinished.abort();
          release();
          answers.denyAll();
        }
      })();
      try {
        for await (const event of events.drain()) {
          // Release the MCP handler only after the caller consumed all preceding stream events.
          if (event.type === "mcp-tool-start") mcpStarts.arrive(event.name);
          else yield event;
        }
      } finally {
        pushSteer = undefined;
        signal.removeEventListener("abort", stop);
        turnFinished.abort();
        release();
        await pump;
      }
    },
    async steer(text) {
      if (!pushSteer) return false;
      pushSteer(text);
      return true;
    },
    async answerPermission(requestId, allowed, denialMessage) {
      answers.answer(requestId, { allowed, ...(denialMessage === undefined ? {} : { denialMessage }) });
    },
    async close() {
      answers.denyAll();
      abort.abort();
    },
  } satisfies ProviderSession;
  return { ...session, compact: (signal) => session.turn({ text: "/compact", signal }, true) };
};
