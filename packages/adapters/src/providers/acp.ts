import { setTimeout as delay } from "node:timers/promises";
import { ClientSideConnection, PROTOCOL_VERSION, ndJsonStream, type Client, type McpServer, type SessionConfigOption, type SessionModeState, type ToolCallUpdate } from "@agentclientprotocol/sdk";
import { ACP_REASONING_CATEGORIES, acpConfigAfterChange, acpReasoningValues, acpSelectOptions, acpThinkingLevel } from "@ownbot/adapter-kit";
import { AgentStdioError, CliSessionMissingError, SandboxRequestError, SandboxUnavailableError, FETCH_URL_TOOL, HTML_RENDER_ARGUMENT_MAX_BYTES, RUN_AGENT_TOOL, WEB_SEARCH_TOOL, contextUsage, isProviderMcpLoadFailure, providerPlan, ownBotToolNamespace, providerWebTool, PROVIDER_RUN_ERROR_MESSAGES, type CliQuestionResult, type ProviderEvent, type ProviderProcess, type ProviderSession, type ProviderSessionFactory, type ProviderStart, type ThinkingLevel } from "@ownbot/adapter-kit";
import { providerMcpEndpoints, streamedRichUiTool } from "../provider-mcp.ts";
import { answerAcpQuestion } from "./acp-question.ts";
import { eventQueue, permissionAnswers } from "./queue.ts";

const WORKSPACE = "/workspace";
/** ACP's error code for a request that needs the agent signed in. */
const AUTH_REQUIRED = -32000;
const RESTART_EXIT_GRACE_MS = 1_000;

type Native = { tool: string; input: Record<string, unknown>; providerTool?: string | null };
type Setup = {
  configOptions?: SessionConfigOption[] | null;
  modes?: SessionModeState | null;
  models?: {
    currentModelId?: string;
    availableModels?: Array<{
      modelId: string;
      _meta?: { supportsReasoningEffort?: boolean; reasoningEfforts?: EffortChoice[] };
      supportedReasoningEfforts?: EffortChoice[];
    }>;
  };
};
type EffortChoice = string | { value?: string; reasoningEffort?: string };

async function configureMode(connection: ClientSideConnection, sessionId: string, setup: Setup, mode: string) {
  // ACP mode ids are agent-defined. Use the configurable mode first, then the legacy mode API.
  const configured = acpSelectOptions(setup.configOptions ?? [], "mode")[0];
  if (configured) {
    if (configured.current === mode) return;
    if (!configured.choices.some(({ value }) => value === mode)) throw new Error("The ACP agent did not offer its asking mode");
    const result = await connection.setSessionConfigOption({ sessionId, configId: configured.id, value: mode });
    if (!acpSelectOptions(result.configOptions, "mode").some(({ id, current }) => id === configured.id && current === mode)) {
      throw new Error("The ACP agent did not apply its asking mode");
    }
  } else if (setup.modes && setup.modes.currentModeId !== mode) {
    if (!setup.modes.availableModes.some(({ id }) => id === mode)) throw new Error("The ACP agent did not offer its asking mode");
    await connection.setSessionMode({ sessionId, modeId: mode });
  }
}

function effortValue(wires: readonly string[] | undefined, level: ThinkingLevel) {
  if (!wires) return;
  return wires.find((value) => value.toLowerCase() === level)
    ?? wires.find((value) => acpThinkingLevel(value) === level);
}

/** The selected model is not among the models the agent offers (an account change can drop it). */
class AcpModelUnavailableError extends Error {
  constructor() {
    super("The selected model is not available in this agent");
    this.name = "AcpModelUnavailableError";
  }
}

async function configureSession(connection: ClientSideConnection, sessionId: string, setup: Setup,
  getConfig: () => SessionConfigOption[] | undefined, model?: string | null, effort?: ThinkingLevel | null) {
  let config = getConfig() ?? setup.configOptions ?? [];
  const modelOptions = acpSelectOptions(config, "model");
  const modelOption = model ? modelOptions.find((option) => option.choices.some(({ value }) => value === model))
    ?? (!setup.models?.availableModels?.length ? modelOptions.find((option) => option.id === "model") : undefined) : undefined;
  let current = setup.models?.currentModelId ?? modelOptions[0]?.current;
  // Only an agent that lists its models can say a model is gone; one that lists none keeps the old path.
  const offered = [
    ...(setup.models?.availableModels ?? []).map((entry) => entry.modelId),
    ...modelOptions.flatMap((option) => option.choices.map(({ value }) => value)),
  ];
  if (model && offered.length && model !== current && !offered.includes(model)) throw new AcpModelUnavailableError();
  const setLegacyModel = (modelId: string, wire?: string) => connection.request<Setup>("session/set_model", {
    sessionId, modelId, ...(wire ? { _meta: { reasoningEffort: wire } } : {}),
  });
  if (model && model !== (modelOption?.current ?? current)) {
    const previousConfig = getConfig();
    const result = modelOption
      ? await connection.setSessionConfigOption({ sessionId, configId: modelOption.id, value: model })
      : await setLegacyModel(model);
    config = acpConfigAfterChange(result?.configOptions, previousConfig, getConfig()) ?? [];
    current = model;
  } else if (model) {
    current = model;
  }
  if (!effort) return;

  const entry = setup.models?.availableModels?.find((option) => option.modelId === current);
  const metadata = entry?._meta;
  if (metadata?.supportsReasoningEffort !== false) {
    const perModel = metadata?.reasoningEfforts ?? entry?.supportedReasoningEfforts;
    const modelEffort = current && effortValue(acpReasoningValues(perModel), effort);
    if (current && modelEffort) {
      await setLegacyModel(current, modelEffort);
      return;
    }
    const thought = acpSelectOptions(config, ...ACP_REASONING_CATEGORIES)[0];
    const value = effortValue(thought?.choices.map((choice) => choice.value), effort);
    if (thought && value) {
      if (thought.current !== value) await connection.setSessionConfigOption({ sessionId, configId: thought.id, value });
      return;
    }
  }
  // An effort the agent does not offer (a bot's older setting) is left to the CLI's default.
}

/**
 * What an ACP permission request is, as a native tool govern() knows: a command (execute), a
 * file change (edit/delete/move: every location), a read, or a generic request with its raw input.
 */
function nativeOf(call: ToolCallUpdate): Native[] {
  const raw = call.rawInput && typeof call.rawInput === "object" ? call.rawInput as Record<string, unknown> : {};
  const identity = { providerTool: call.name || null };
  const generic = { tool: RUN_AGENT_TOOL, input: { title: call.title, kind: call.kind, rawInput: call.rawInput }, ...identity };
  const web = providerWebTool(call.name ?? "");
  const writes = call.kind === "execute" || call.kind === "edit" || call.kind === "delete" || call.kind === "move";
  if (web && !writes && call.kind !== "read") return [{ tool: web, input: raw, ...identity }];
  const paths = [...new Set([
    ...(call.locations ?? []).map(({ path }) => path),
    ...[raw.path, raw.filePath, raw.file_path].filter((path): path is string => typeof path === "string"),
  ])];
  switch (call.kind) {
    case "execute": {
      const command = [raw.command, raw.CommandLine].find((value): value is string => typeof value === "string" && Boolean(value.trim()))
        ?? (Array.isArray(raw.command) && raw.command.every((part) => typeof part === "string") ? raw.command.join(" ") : undefined);
      return [command?.trim() ? { tool: "Bash", input: { command } } : generic];
    }
    case "move":
      // A move permission must identify both endpoints.
      if (paths.length < 2) return [{ tool: "Edit", input: { file_path: "" } }];
      return paths.map((file) => ({ tool: "Edit", input: { file_path: file } }));
    case "edit": case "delete":
      return (paths.length ? paths : [""]).map((file) => ({ tool: "Edit", input: { file_path: file } }));
    case "read":
      return (paths.length ? paths : [""]).map((file) => ({ tool: "Read", input: { file_path: file } }));
    case "fetch":
      return [typeof raw.url === "string" ? { tool: FETCH_URL_TOOL, input: raw, ...identity }
        : typeof raw.query === "string" ? { tool: WEB_SEARCH_TOOL, input: raw } : generic];
    case "search":
      if (!paths.length && typeof raw.pattern !== "string" && typeof raw.query === "string") return [generic];
      return (paths.length ? paths : ["."]).map((file) => ({
        tool: "Grep", input: { file_path: file, ...(typeof raw.pattern === "string" ? { pattern: raw.pattern } : {}) },
      }));
    default:
      return [generic];
  }
}

function authRequired(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === AUTH_REQUIRED;
}

function sandboxFailure(error: unknown): boolean {
  return error instanceof AgentStdioError || error instanceof SandboxRequestError || error instanceof SandboxUnavailableError;
}

/** The agent no longer has a loaded session's history, as Antigravity reports a lost trajectory. */
function historyLost(error: unknown): boolean {
  return error instanceof Error && /\b(?:trajectory|session) not found\b/i.test(error.message);
}

const WARNING_LINE = "\u26a0 ";
const RETRY_HEADER = /^API error \(attempt [0-9]+\)/;
const DETAIL_WINDOW = 640;

function warningError(detail: string): Error {
  // Send only a fixed reason. Diagnostic prose can contain account or request data.
  if (/\b429\b|rate[ _-]?limit|too many requests/i.test(detail)) return new Error("ACP service reported rate limiting.");
  if (/quota|usage limit|limit reached|out of credits|billing|insufficient (?:credits?|balance|funds)/i.test(detail)) {
    return new Error("ACP service reported an account usage limit.");
  }
  if (/\b(?:500|502|503|504|ETIMEDOUT|ECONNRESET)\b|temporarily unavailable|overloaded|gateway timeout/i.test(detail)) {
    return new Error("ACP service is temporarily unavailable.");
  }
  return new Error("ACP service stopped before delivering an answer.");
}

function warningAnswer(emit: (text: string) => void) {
  let phase: "opening" | "notice" | "terminal" | "answer" = "opening";
  let prefix = "";
  let head = "";
  let tail = "";
  let sawNotice = false;

  function capture(text: string, start: number, end: number) {
    const cutoff = Math.min(end, start + DETAIL_WINDOW - head.length);
    // Copy these windows so retaining a short notice cannot retain the original chunk.
    if (start < cutoff) head += Buffer.from(text.slice(start, cutoff)).toString();
    if (cutoff < end) {
      const tailStart = Math.max(cutoff, end - DETAIL_WINDOW);
      tail = Buffer.from((tail + text.slice(tailStart, end)).slice(-DETAIL_WINDOW)).toString();
    }
  }

  return {
    push(text: string) {
      let start = 0;
      while (start < text.length) {
        if (phase === "answer") {
          emit(text.slice(start));
          return;
        }
        if (phase === "terminal") {
          capture(text, start, text.length);
          return;
        }
        if (phase === "opening") {
          prefix += text[start++]!;
          // The previous retry's line break can also introduce the next warning.
          const marker = sawNotice && !prefix.startsWith("\n") ? WARNING_LINE : "\n" + WARNING_LINE;
          if (prefix === marker) {
            sawNotice = true;
            head = tail = prefix = "";
            phase = "notice";
          } else if (!marker.startsWith(prefix)) {
            phase = "answer";
            emit(prefix + text.slice(start));
            return;
          }
          continue;
        }
        const end = text.indexOf("\n", start);
        capture(text, start, end < 0 ? text.length : end);
        if (end < 0) return;
        phase = RETRY_HEADER.test(head) ? "opening" : "terminal";
        start = end + 1;
      }
    },
    finish() {
      if (phase === "answer") return;
      if (phase === "opening" && prefix && (!sawNotice || prefix !== "\n")) {
        emit(prefix);
      } else if (sawNotice) {
        throw warningError(head + " " + tail);
      }
    },
  };
}

function mcpLoadFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const detail = "data" in error ? error.data : undefined;
  return isProviderMcpLoadFailure(error.message)
    || (typeof detail === "string" && isProviderMcpLoadFailure(detail))
    || (typeof detail === "object" && detail !== null
      && Object.values(detail).some((value) => typeof value === "string" && isProviderMcpLoadFailure(value)));
}

async function closeForRestart(process: ProviderProcess): Promise<void> {
  // EOF lets the computer report a clean exit and keep the existing egress proxy for the retry.
  const exited = await Promise.race([
    process.end().then(() => process.exited).then(() => true, () => false),
    delay(RESTART_EXIT_GRACE_MS, false, { ref: false }),
  ]);
  if (!exited) process.kill();
  await process.exited;
}

/**
 * An agent speaking the Agent Client Protocol,
 * started with `args` in the bot's agent computer. OwnBot's tools reach it through the computer's
 * MCP relay; permission requests become governed native tools; the ACP session id is saved and
 * loaded again when the agent can load sessions.
 */
export function acpSession(args: readonly string[], options: {
  /** An auth method that signs in with the key in the agent's environment, used when a session needs sign-in. */
  keyMethod?: string;
  /** The provider's asking mode, when known from its launch configuration. */
  askingMode?: string;
  reportsMcpLoadFailure?: boolean;
  /** Recognize server notices presented as opening answer chunks. */
  failsWithWarningAnswer?: boolean;
  lateContextUsage?: boolean;
  cumulativeToolArguments?: boolean;
} = {}): ProviderSessionFactory {
  async function open(start: ProviderStart, process: ProviderProcess, restarted: boolean): Promise<ProviderSession> {
    let events = eventQueue<ProviderEvent>();
    const answers = permissionAnswers(false);
    const requested = new Set<string>();
    const activities = new Map<string, ToolCallUpdate>();
    const richCalls = new Map<string, { tool: string; args?: string }>();
    const setupConfigs = new Map<string, SessionConfigOption[]>();
    let sessionId: string;
    let sequence = 0;
    let live = false;
    // A loaded session needs a replayed baseline before its cumulative cost can be attributed.
    let sessionCostUsd: number | undefined = start.sessionId ? undefined : 0;
    let reportedCostUsd: number | undefined;
    // Aborts when the current turn ends, so an unanswered question never outlives its turn.
    let turnQuestionSignal: AbortSignal | undefined;
    let permissionDenied = false;
    let mcpFailed = false;
    let opening: ReturnType<typeof warningAnswer> | undefined;
    const emitText = (delta: string) => events.push({ type: "text", delta });
    const answer = (text: string) => opening ? opening.push(text) : emitText(text);
    // A call the agent routes to OwnBot's MCP server carries the tool's namespaced name, with or
    // without the agent's "mcp__" prefix. Those calls are governed when the bridge runs them.
    const ownbotTool = (call: ToolCallUpdate) => (call.kind == null || call.kind === "other")
      && [call.name, call.title].some((value) => {
        const qualified = value?.startsWith("mcp__") ? value.slice(5) : value;
        const split = qualified?.indexOf("__") ?? -1;
        return split > 0 && qualified!.slice(0, split) === ownBotToolNamespace(qualified!.slice(split + 2));
      });

    const client: Client = {
      async requestPermission(request) {
        if (!live || request.sessionId !== sessionId) return { outcome: { outcome: "cancelled" } };
        requested.add(request.toolCall.toolCallId);
        const allowOnce = request.options.find(({ kind }) => kind === "allow_once");
        if (!allowOnce || request.options.filter(({ optionId }) => optionId === allowOnce.optionId).length !== 1) {
          return { outcome: { outcome: "cancelled" } };
        }
        let allowed = true;
        const call = { ...activities.get(request.toolCall.toolCallId), ...request.toolCall };
        // OwnBot's own MCP calls are governed when the bridge runs them.
        for (const native of ownbotTool(call) ? [] : nativeOf(call)) {
          const requestId = `acp-${++sequence}`;
          const answer = answers.wait(requestId, start.signal);
          events.push({ type: "permission", request: { requestId, ...native, activityId: request.toolCall.toolCallId } });
          if (!(await answer)) { allowed = false; permissionDenied = true; break; }
        }
        const option = allowed ? allowOnce : request.options.find(({ kind }) => kind === "reject_once");
        return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } };
      },
      async createElicitation(params) {
        if (start.noTools || !live || !turnQuestionSignal || !("sessionId" in params) || params.sessionId !== sessionId) {
          return { action: "cancel" };
        }
        const questionSignal = AbortSignal.any([turnQuestionSignal, start.signal]);
        return answerAcpQuestion(params, questionSignal, (questions) => new Promise<CliQuestionResult | undefined>((resolve) => {
          const cancel = () => resolve(undefined);
          questionSignal.addEventListener("abort", cancel, { once: true });
          events.push({ type: "question", questions, signal: questionSignal, respond(result) {
            questionSignal.removeEventListener("abort", cancel);
            resolve(result);
          } });
        }));
      },
      async sessionUpdate({ sessionId: updatedSessionId, update }) {
        // A loaded session replays its history first: only what the current turn says is shown.
        if (!live && update.sessionUpdate === "config_option_update") setupConfigs.set(updatedSessionId, update.configOptions);
        if (update.sessionUpdate === "usage_update" && (updatedSessionId === sessionId || updatedSessionId === start.sessionId)) {
          const cost = update.cost;
          if (cost?.currency === "USD" && Number.isFinite(cost.amount) && cost.amount >= 0) {
            if (live) reportedCostUsd = cost.amount;
            else sessionCostUsd = cost.amount;
          }
        }
        if (!live || updatedSessionId !== sessionId) return;
        if (update.sessionUpdate === "usage_update") {
          const sample = contextUsage(update.used, update.size);
          if (sample) events.push(sample);
        } else if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          if (options.reportsMcpLoadFailure && isProviderMcpLoadFailure(update.content.text)) mcpFailed = true;
          if (!mcpFailed) answer(update.content.text);
        }
        else if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text") events.push({ type: "reasoning", delta: update.content.text });
        else if (update.sessionUpdate === "plan") {
          const plan = providerPlan(update.entries, "content", "status");
          if (plan) events.push(plan);
        }
        else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          const id = update.toolCallId;
          const previous = richCalls.get(id);
          const named = options.cumulativeToolArguments && update.title
            ? streamedRichUiTool(update.title.split(": ", 1)[0]!, start.tools.list, true) : undefined;
          if (named || previous) {
            const tool = previous?.tool ?? named!;
            if (!previous && (update.sessionUpdate !== "tool_call" || richCalls.size >= 64)) return;
            if (previous && previous.args === undefined) return;
            const content = update.content?.length === 1 ? update.content[0] : undefined;
            const args = content?.type === "content" && content.content.type === "text" ? content.content.text : undefined;
            if (update.status !== "in_progress" || args === undefined || args.length > HTML_RENDER_ARGUMENT_MAX_BYTES ||
              (previous?.args !== undefined && !args.startsWith(previous.args))) {
              richCalls.set(id, { tool });
              if (previous) events.push({ type: "tool-arguments", callKey: id, tool, delta: "", discarded: true });
            } else if (previous || [...richCalls.values()].filter((call) => call.args !== undefined).length < 4) {
              richCalls.set(id, { tool, args });
              events.push({ type: "tool-arguments", callKey: id, tool, delta: args.slice(previous?.args?.length ?? 0) });
            } else richCalls.set(id, { tool });
            return;
          }
          const call = { ...activities.get(id), ...update };
          activities.set(id, call);
          if (ownbotTool(call) || requested.has(id) || update.status === "pending" || update.status == null) return;
          const tool = call.name ?? call.kind ?? "agent_tool";
          const input = {
            title: call.title, kind: call.kind, rawInput: call.rawInput, path: call.locations?.[0]?.path,
          };
          const phase = update.status === "in_progress" ? "started" : update.status === "completed" ? "completed" : "failed";
          events.push({ type: "activity", id, tool, input, phase, output: call.rawOutput ?? call.content });
        }
      },
    };
    let transportFailure: unknown;
    const saveTransportFailure = (error: unknown): never => {
      transportFailure ??= error;
      throw error;
    };
    const input = new WritableStream<Uint8Array>({
      write: (chunk) => process.write(chunk).catch(saveTransportFailure),
      close: () => process.end(),
    });
    const stdout = process.stdout[Symbol.asyncIterator]();
    const output = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await stdout.next().catch(saveTransportFailure);
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
    });
    const connection = new ClientSideConnection(() => client, ndJsonStream(input, output));

    try {
      const init = await connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false }, terminal: false,
          // Question forms are shown in chat; a turn without tools has nobody to ask.
          ...(start.noTools ? {} : { elicitation: { form: {} } }),
        },
        clientInfo: { name: "ownbot", version: "1" },
      });
      const relay = process.relay;
      const mcpServers: McpServer[] = relay
        ? providerMcpEndpoints(relay, start.tools.list).map((endpoint) => ({
          ...endpoint, type: "http", headers: [{ name: "Authorization", value: `Bearer ${relay.token}` }],
        }))
        : [];
      const keyMethod = options.keyMethod && init.authMethods?.some((method) => method.id === options.keyMethod) ? options.keyMethod : undefined;
      // An agent that needs sign-in can authenticate with its key once before we repeat the request.
      const signedIn = async <T>(call: () => Promise<T>, preferRestart = false): Promise<T> => {
        try {
          return await call();
        } catch (error) {
          if (!keyMethod || !authRequired(error)) throw error;
          if (preferRestart && !restarted && await process.hasSignInFile) throw error;
          await connection.authenticate({ methodId: keyMethod });
          return await call();
        }
      };
      let setup: Setup;
      if (start.sessionId) {
        if (!init.agentCapabilities?.loadSession) throw new CliSessionMissingError();
        const resumed = start.sessionId;
        try {
          setup = await signedIn(() => connection.request<Setup>("session/load", { sessionId: resumed, cwd: WORKSPACE, mcpServers }));
        } catch (error) {
          if (transportFailure !== undefined || sandboxFailure(error) || start.signal.aborted) throw error;
          if (options.reportsMcpLoadFailure && mcpLoadFailure(error)) throw error;
          throw new CliSessionMissingError();
        }
        sessionId = resumed;
      } else {
        const opened = await signedIn(() => connection.request<Setup & { sessionId: string }>("session/new", { cwd: WORKSPACE, mcpServers }), true);
        sessionId = opened.sessionId;
        setup = opened;
      }
      if (start.model || start.thinkingLevel) {
        try {
          await configureSession(connection, sessionId, setup, () => setupConfigs.get(sessionId), start.model, start.thinkingLevel);
        } catch (error) {
          if (error instanceof AcpModelUnavailableError || sandboxFailure(error) || start.signal.aborted) throw error;
          throw new Error("The ACP agent could not apply the selected model or effort");
        }
      }
      const mode = options.askingMode;
      if (mode) {
        await configureMode(connection, sessionId, {
          ...setup, configOptions: setupConfigs.get(sessionId) ?? setup.configOptions,
        }, mode);
      }
    } catch (error) {
      error = transportFailure ?? error;
      if (!restarted && !start.signal.aborted && authRequired(error) && await process.hasSignInFile) {
        await closeForRestart(process);
      } else {
        process.kill();
        await process.exited;
      }
      throw options.reportsMcpLoadFailure && mcpLoadFailure(error) ? new Error(PROVIDER_RUN_ERROR_MESSAGES.mcpLoad) : error;
    }
    let first = true;

    return {
      sessionId,
      async *turn({ text, signal }) {
        events = eventQueue<ProviderEvent>();
        requested.clear();
        activities.clear();
        richCalls.clear();
        permissionDenied = false;
        mcpFailed = false;
        opening = options.failsWithWarningAnswer ? warningAnswer(emitText) : undefined;
        events.push({ type: "session", sessionId });
        reportedCostUsd = undefined;
        live = true;
        const turnFinished = new AbortController();
        turnQuestionSignal = AbortSignal.any([signal, turnFinished.signal]);
        // ACP has no portable instructions field. Loaded chats retain their original instructions.
        const firstOfLoaded = first && start.sessionId !== undefined;
        const instructions = first
          ? [firstOfLoaded && !start.freshSession ? start.toolInstructions : start.instructions, start.skillInstructions].filter(Boolean).join("\n\n")
          : undefined;
        const prompt = instructions ? `${instructions}\n\n${text}` : text;
        first = false;
        const cancel = () => { void connection.cancel({ sessionId }).catch(() => {}); answers.denyAll(); };
        signal.addEventListener("abort", cancel, { once: true });
        const prompted = connection.prompt({ sessionId, prompt: [{ type: "text", text: prompt }] }).then(async (response) => {
          try {
            if (mcpFailed) throw new Error(PROVIDER_RUN_ERROR_MESSAGES.mcpLoad);
            signal.throwIfAborted();
            opening?.finish();
            opening = undefined;
            // Some agents end the turn as cancelled after receiving a permission denial.
            const cancelledAfterDenial = permissionDenied && !signal.aborted && !start.signal.aborted;
            if (response.stopReason === "refusal" || (response.stopReason === "cancelled" && !cancelledAfterDenial)) {
              throw new Error(`ACP turn ${response.stopReason}`);
            }
            // Some agents publish their final usage after replying to session/prompt.
            await delay(options.lateContextUsage ? 100 : 0, undefined, { signal });
          } finally {
            const costUsd = reportedCostUsd !== undefined && sessionCostUsd !== undefined && reportedCostUsd >= sessionCostUsd
              ? reportedCostUsd - sessionCostUsd : null;
            if (response.usage) {
              const { inputTokens, outputTokens, totalTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens } = response.usage;
              // ACP agents can include cache in inputTokens or report it separately. Add it only
              // when the total accounts for it separately, allowing for separate reasoning tokens.
              const cacheTokens = (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0);
              const thought = thoughtTokens ?? 0;
              const remainder = totalTokens - inputTokens - outputTokens;
              const separateCache = remainder !== thought && (remainder === cacheTokens || remainder === cacheTokens + thought);
              events.push({ type: "usage", usage: { model: start.model ?? "acp", inputTokens: inputTokens + (separateCache ? cacheTokens : 0), outputTokens, costUsd } });
            } else if (costUsd !== null) {
              events.push({ type: "usage", usage: { model: start.model ?? "acp", inputTokens: null, outputTokens: null, costUsd } });
            }
          }
          events.push({ type: "done" });
          events.close();
        }).catch((error: unknown) => events.fail(
          transportFailure ?? (options.reportsMcpLoadFailure && (mcpFailed || mcpLoadFailure(error))
            ? new Error(PROVIDER_RUN_ERROR_MESSAGES.mcpLoad)
            // Antigravity loads a session whose history is gone and fails only its first prompt.
            : firstOfLoaded && historyLost(error) ? new CliSessionMissingError() : error),
        ));
        try {
          yield* events.drain();
        } finally {
          signal.removeEventListener("abort", cancel);
          live = false;
          turnFinished.abort();
          turnQuestionSignal = undefined;
          await prompted;
          sessionCostUsd = reportedCostUsd;
        }
      },
      async answerPermission(requestId, allowed) {
        answers.answer(requestId, allowed);
      },
      async close() {
        answers.denyAll();
        process.kill();
        await process.exited;
      },
    };
  }

  return async (start) => {
    if (start.nativeTools === "ownbot_only") throw new SandboxUnavailableError();
    let process: ProviderProcess | undefined;
    let restarted = false;
    const launch = async () => {
      start.signal.throwIfAborted();
      process = await start.launch([...args], start.signal, { relay: !start.noTools });
      return open(start, process, restarted);
    };

    const canRestart = async (error: unknown, signal: AbortSignal) =>
      !restarted && authRequired(error) && !signal.aborted && await process?.hasSignInFile;
    let session: ProviderSession;
    try {
      session = await launch();
    } catch (error) {
      if (!await canRestart(error, start.signal)) throw error;
      restarted = true;
      session = await launch();
    }
    return {
      get sessionId() { return session.sessionId; },
      async *turn(input) {
        let sessionEvent: Extract<ProviderEvent, { type: "session" }> | undefined;
        let started = false;
        try {
          for await (const event of session.turn(input)) {
            if (!started && event.type === "session") {
              sessionEvent = event;
              continue;
            }
            if (!started && sessionEvent) yield sessionEvent;
            started = true;
            yield event;
          }
        } catch (error) {
          // An auth failure after output or a tool request cannot safely replay the prompt.
          if (started || !process || !await canRestart(error, input.signal)) throw error;
          restarted = true;
          await closeForRestart(process);
          input.signal.throwIfAborted();
          session = await launch();
          yield* session.turn(input);
        }
      },
      answerPermission: (id, allowed) => session.answerPermission(id, allowed),
      close: () => session.close(),
    };
  };
}
