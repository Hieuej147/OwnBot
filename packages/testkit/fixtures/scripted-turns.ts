import { setTimeout as delay } from "node:timers/promises";
import { providerMcpToolSchema } from "@ownbot/adapters";
import { PROVIDER_RUN_ERROR_MESSAGES, type InternalEvent, type StoredToolCall, type ToolCallErrorCode } from "@ownbot/contracts";
import type { CompleteInput, LlmCallUsage, RunInput } from "@ownbot/runner/executor/agent-runtime.ts";
import type { InternalRuntime } from "@ownbot/runner/executor/internal-runtime.ts";
import { isApprovalPending, toolOutcome } from "@ownbot/runner/tools/governed.ts";
import { ToolCallError } from "@ownbot/runner/tools/types.ts";

interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
}

interface ToolCall {
  id: string;
  name: string;
  arguments: string;
  splitArgsAt?: number[];
}

type ScriptedResponse = (
  | { kind: "stream"; chunks: string[]; delayMs?: number; usage?: Usage; splitMultibyte?: boolean }
  | { kind: "error"; status: number; message: string }
  | { kind: "hang"; delayMs: number }
  | { kind: "truncate" | "midstream-error"; chunks: string[]; delayMs?: number; errorMessage?: string }
  | { kind: "tool-calls"; calls: ToolCall[]; text?: string[]; delayMs?: number; usage?: Usage; afterFrame?: (index: number) => Promise<void> }
) & { before?: (signal: AbortSignal) => Promise<void>; afterText?: (signal: AbortSignal) => Promise<void>; reasoning?: string };

export interface ScriptedStep {
  response: ScriptedResponse;
}

interface TurnTrace {
  body: unknown;
  closed: Promise<void>;
  clientAborted: boolean;
}

interface TurnSettings {
  model: string;
  provider?: string;
  timeoutMs?: number;
  priceInPerMTok?: number;
  priceOutPerMTok?: number;
}

export interface ScriptedTurns {
  requests: TurnTrace[];
  runtime(settings: TurnSettings): InternalRuntime;
  stop(): Promise<void>;
}

type TranscriptEntry = { role: string; content: string | null; tool_call_id?: string; tool_calls?: StoredToolCall[] };

/** Builds the scripted request trace, keeping each answer next to the call it resolves. */
function transcriptOf(history: RunInput["messages"]): TranscriptEntry[] {
  const results = new Map<string, string>();
  for (const { role, text, toolCallId } of history) {
    if (role === "tool" && toolCallId !== undefined && !results.has(toolCallId)) results.set(toolCallId, text);
  }
  const transcript: TranscriptEntry[] = [];
  for (const { role, text, toolCalls } of history) {
    if (role === "tool") continue;
    const calls: StoredToolCall[] = [];
    const answers: TranscriptEntry[] = [];
    for (const { id, type, function: tool } of toolCalls ?? []) {
      const content = results.get(id);
      if (content === undefined) continue;
      calls.push({ id, type, function: tool });
      answers.push({ role: "tool", content, tool_call_id: id });
      results.delete(id);
    }
    if (calls.length > 0) transcript.push({ role, content: text || null, tool_calls: calls }, ...answers);
    else if (text || !toolCalls?.length) transcript.push({ role, content: text });
  }
  return transcript;
}

/** Plays supplied events directly at the runtime boundary for DB, HTTP and governance tests. */
export function scriptTurns(steps: ScriptedStep[]): ScriptedTurns {
  const requests: TurnTrace[] = [];
  const stop = new AbortController();
  let index = 0;
  const next = (body: unknown) => {
    const step = steps[Math.min(index++, steps.length - 1)];
    if (!step) throw new Error("Unexpected turn in an empty script.");
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    const trace = { body, closed: promise, clientAborted: false };
    requests.push(trace);
    return { response: step.response, close(aborted: boolean) { trace.clientAborted = aborted; resolve(); } };
  };
  return {
    requests,
    async stop() { stop.abort(); },
    runtime: (settings) => scriptedRuntimeFrom(settings, (body) => Promise.resolve(next(body)), stop.signal),
  };
}

export function scriptedRuntimeFrom(
  settings: TurnSettings,
  next: (body: unknown, signal: AbortSignal) => Promise<{ response: ScriptedResponse; close(aborted: boolean): void }>,
  stop: AbortSignal = new AbortController().signal,
): InternalRuntime {
  const record = (model: string, usage: Usage | undefined, save: RunInput["recordLlmCall"]) => {
    const input = usage?.prompt_tokens ?? null;
    const output = usage?.completion_tokens ?? null;
    const priced = input === null || output === null || settings.priceInPerMTok === undefined || settings.priceOutPerMTok === undefined
      ? null : (input * settings.priceInPerMTok + output * settings.priceOutPerMTok) / 1_000_000;
    const row: LlmCallUsage = {
      provider: settings.provider ?? "openrouter", model, inputTokens: input, outputTokens: output,
      costUsd: usage?.cost ?? priced,
    };
    return save?.(row);
  };
  const complete = async (input: CompleteInput): Promise<string> => {
    const model = input.modelId ?? settings.model;
    const turn = await next({ model, messages: [{ role: "system", content: input.system }, { role: "user", content: input.user }] }, stop);
    try {
      const response = turn.response;
      if (response.kind === "hang") await delay(response.delayMs, undefined, { signal: stop });
      await record(model, "usage" in response ? response.usage : undefined, input.recordLlmCall);
      if (response.kind !== "stream") throw new Error("Scripted short call failed.");
      for (const chunk of response.chunks) {
        if (chunk && response.delayMs) await delay(response.delayMs, undefined, { signal: stop });
      }
      return response.chunks.join("");
    } finally {
      turn.close(false);
    }
  };
  return {
    complete,
    title: ({ userText, replyText, ...input }) => complete({
      ...input, system: "Write a short title in the language of the user's message.",
      user: `User's message:\n${userText}\n\nStart of the assistant's reply:\n${replyText}`, maxOutputTokens: 64,
    }),
    async run(input, emit) {
      const { threadId, runId } = input;
      const scope = { threadId, runId };
      const model = input.modelId ?? settings.model;
      const tools = input.tools?.tools ?? [];
      const signal = AbortSignal.any([stop, AbortSignal.timeout(settings.timeoutMs ?? 30_000), ...(input.signal ? [input.signal] : [])]);
      const messages = transcriptOf(input.messages);
      if (input.instructions) messages.unshift({ role: "system", content: input.instructions });
      if (input.untrustedPayload) {
        const data = JSON.stringify(input.untrustedPayload.data).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        const lastUser = [...messages].reverse().find((message) => message.role === "user");
        if (lastUser) lastUser.content += `\n\n[Inbound webhook, ${input.untrustedPayload.encoding}]\n<untrusted_webhook_payload>\n${data}\n</untrusted_webhook_payload>`;
      }
      const offered = tools.map((tool) => ({ type: "function", function: {
        name: tool.name, description: tool.description, parameters: tool.jsonSchema ?? providerMcpToolSchema(tool.inputSchema),
      } }));
      for (let step = 0; ; step += 1) {
        await input.beforeLlmCall?.();
        const turn = await next({ model, messages: [...messages], ...(offered.length ? { tools: offered } : {}) }, signal);
        const { response } = turn;
        const messageId = crypto.randomUUID();
        let interrupted = false;
        let terminal: InternalEvent | undefined;
        let usage: Usage | undefined;
        try {
          if (response.kind === "hang") await delay(response.delayMs, undefined, { signal });
          signal.throwIfAborted();
          await response.before?.(signal);
          if (response.reasoning) {
            const id = crypto.randomUUID();
            await emit({ type: "reasoning", payload: { id, phase: "start" } });
            await emit({ type: "reasoning", payload: { id, phase: "delta", delta: response.reasoning } });
            await response.afterText?.(signal);
            await emit({ type: "reasoning", payload: { id, phase: "end" } });
          }
          const chunks = response.kind === "tool-calls" ? response.text ?? [] : "chunks" in response ? response.chunks : [];
          if (chunks.some(Boolean)) {
            await emit({ type: "thread.message.created", payload: { ...scope, messageId, role: "assistant" } });
            for (const [index, delta] of chunks.filter(Boolean).entries()) {
              await emit({ type: "thread.progress", payload: { ...scope, messageId, delta } });
              if (index === 0 && !response.reasoning) await response.afterText?.(signal);
              if ("delayMs" in response && response.delayMs) await delay(response.delayMs, undefined, { signal });
            }
            await emit({ type: "thread.message.ended", payload: { ...scope, messageId } });
          }
          if (response.kind === "error" || response.kind === "truncate" || response.kind === "midstream-error" || response.kind === "hang") {
            const message = response.kind === "error" && response.status === 401
              ? PROVIDER_RUN_ERROR_MESSAGES.signIn : PROVIDER_RUN_ERROR_MESSAGES.other;
            terminal = { type: "run.failed", payload: { ...scope, code: "provider", message } };
          }
          if (response.kind === "tool-calls") {
            const results: TranscriptEntry[] = [];
            for (const { id: toolCallId, name: toolName, arguments: raw, splitArgsAt = [] } of response.calls) {
              const tool = tools.find(({ name }) => name === toolName);
              await emit({ type: "tool.call.started", payload: { ...scope, parentMessageId: messageId, toolCallId, toolName } });
              await response.afterFrame?.(0);
              let start = 0;
              for (const end of [...splitArgsAt.filter((offset) => offset > 0 && offset < raw.length), raw.length]) {
                await emit({ type: "tool.call.args", payload: { ...scope, toolCallId, delta: raw.slice(start, end) } });
                start = end;
              }
              await emit({ type: "tool.call.ended", payload: { ...scope, toolCallId } });
              let error: ToolCallErrorCode | undefined;
              let content: string;
              try {
                if (!tool) {
                  await input.tools?.refuseUnknownTool(toolName, toolCallId);
                  throw new ToolCallError("unknown_tool", "unknown tool");
                }
                let parsed: unknown;
                try { parsed = JSON.parse(raw); }
                catch { throw new ToolCallError("invalid_arguments", "invalid tool arguments"); }
                const result = await tool.execute(parsed, { toolCallId });
                if (isApprovalPending(result)) { interrupted = true; continue; }
                ({ content, error } = toolOutcome(result));
              } catch (failure) {
                if (!(failure instanceof ToolCallError)) throw failure;
                error = failure.code;
                content = failure.message;
              }
              results.push({ role: "tool", content, tool_call_id: toolCallId });
              await emit({ type: "tool.call.result", payload: { ...scope, messageId: crypto.randomUUID(), toolCallId, content, ...(error ? { error } : {}) } });
            }
            messages.push({ role: "assistant", content: chunks.join("") || null, tool_calls: response.calls.map((call) => ({
              id: call.id, type: "function", function: { name: call.name, arguments: call.arguments },
            })) }, ...results);
          }
          signal.throwIfAborted();
          // Scripted usage arrives at the end of the response.
          usage = "usage" in response ? response.usage : undefined;
        } catch (error) {
          if (!signal.aborted) throw error;
          terminal = input.signal?.aborted
            ? { type: "run.cancelled", payload: scope }
            : { type: "run.failed", payload: { ...scope, code: "provider", message: PROVIDER_RUN_ERROR_MESSAGES.other } };
        } finally {
          await record(model, usage, input.recordLlmCall);
          turn.close(signal.aborted);
        }
        if (terminal) {
          await emit(terminal);
          return;
        }
        if (interrupted || response.kind !== "tool-calls" || !tools.length || step === 7) break;
      }
      await emit({ type: "run.completed", payload: scope });
    },
  };
}
