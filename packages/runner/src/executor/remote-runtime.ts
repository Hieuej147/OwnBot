import { createHash } from "node:crypto";
import type { A2UIForwardedProps } from "@ag-ui/a2ui-middleware";
import type { ActionGateway, ActionScope } from "@ownbot/adapter-kit";
import { EventType, PROTOCOL_VERSION, type ContentPart, type ImagePart, type RunFinishedEvent } from "@ag-ui/core";
import {
  type GuardedResponse,
  GuardedHttpError,
  type Resolver,
  SseError,
  guardedRequest,
  sseData,
} from "@ownbot/adapters";
import { HTML_RENDER_ARGUMENT_MAX_BYTES, HTML_RENDER_TOOL, TOOL_ARGUMENTS_MAX_BYTES, TOOL_CALL, UI_SHOW_ARGUMENT_MAX_BYTES,
  REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE, REMOTE_RUN_ERROR_MESSAGE, REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE,
  isA2uiTool, isRichUiTool, redactCliOutput, REMOTE_AGENT_TOOL, type ProviderStateSource, type StoredProviderState } from "@ownbot/contracts";
import { createIngress, IngressError } from "../agui/ingress.ts";
import { remoteA2uiCatalog } from "../agui/a2ui-middleware.ts";
import { runErrorFrame } from "../agui/mapper.ts";
import { type RemoteAgentCredential, type RemoteAgentSettings, checkRemoteEndpoint } from "../env.ts";
import { ActionRefusedError } from "../gateway/gateway.ts";
import { logEvent } from "../logging/logger.ts";
import { type AgentRuntime, type DialGovernor, DialRefusedError, type FrameSink, type RunInput, type RunMessage } from "./agent-runtime.ts";
import { type RuntimeBot, remoteStateSource } from "./runtime-registry.ts";
import type { Bot } from "@ownbot/db";

/**
 * The thread id a remote agent sees for an OwnBot thread: a UUID made from a SHA-256 of the
 * bot and thread ids. Stable, so the remote keeps its own conversation state across runs; it does
 * not reveal the OwnBot id, and two bots never share one.
 */
export function remoteThreadId(botId: string, threadId: string, contextKey?: string): string {
  const hash = createHash("sha256").update(`ownbot-remote-thread:${botId}:${threadId}`);
  if (contextKey) hash.update(`:context:${contextKey}`);
  const hex = hash.digest("hex");
  // RFC 9562 version 8 (custom) and variant 10.
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Remote chat and short calls use the same audited dial authorization. */
export function remoteDial(gateway: ActionGateway, scope: ActionScope, stillAuthorized?: () => Promise<boolean>): DialGovernor {
  return {
    async govern(host, open) {
      try {
        const outcome = await gateway.govern(scope, {
          tool: REMOTE_AGENT_TOOL, intent: "fetch", toolCallId: null, target: { host }, args: undefined,
          async execute(_args, permit) {
            if (stillAuthorized && !await stillAuthorized()) throw new DialRefusedError();
            return open(permit);
          },
        });
        if (outcome.status === "completed") return outcome.result;
      } catch (error) {
        if (!(error instanceof ActionRefusedError)) throw error;
      }
      throw new DialRefusedError();
    },
    redeem: (permit) => gateway.redeem(permit),
  };
}

/**
 * A stored message as AG-UI 0.0.59 sends it, with the provider state the agent
 * gave for its calls or for it as `encryptedValue`, only when `source` (this
 * endpoint's origin) is the one that gave it: never another endpoint's, never the built-in runtime's.
 */
function wireMessage(message: RunMessage, source: ProviderStateSource | null, parts?: ContentPart[]): Record<string, unknown> {
  const stateOf = (target: (state: StoredProviderState) => boolean): { encryptedValue: string } | Record<string, never> => {
    const state = source?.kind !== "remote" ? undefined : message.providerState?.find((entry) => target(entry) && entry.source.kind === "remote" && entry.source.origin === source.origin);
    return state ? { encryptedValue: state.value } : {};
  };
  const content = parts?.length ? [{ type: "text", text: message.text }, ...parts] : message.text;
  switch (message.role) {
    case "assistant":
      return {
        id: message.id,
        role: "assistant",
        content: message.text,
        ...(message.toolCalls?.length
          ? {
              toolCalls: message.toolCalls.map((call) => ({
                ...call,
                ...stateOf(({ target }) => target.kind === "tool_call" && target.toolCallId === call.id),
              })),
            }
          : {}),
      };
    case "tool":
      return {
        id: message.id,
        role: "tool",
        content,
        toolCallId: message.toolCallId ?? "",
        ...(message.toolError !== undefined ? { error: message.toolError } : {}),
        ...stateOf(({ target }) => target.kind === "message"),
      };
    default:
      return { id: message.id, role: message.role, content };
  }
}

/** Why a remote run failed, for the server log only: never what the remote sent but its own error code, cut short. */
type RemoteFailure = { failure: string; status?: number; remoteCode?: string };
const MAX_CONTINUATION_ROUNDS = 8;
/**
 * The bot's standing role for its remote agent, as OpenBot sends one (server/src/copilot.ts
 * standingRoleMessage). Sent as AG-UI context, like the instructions: some frameworks (Pydantic AI)
 * drop a client's system messages.
 */
export function remoteBotRole(bot: Pick<Bot, "name" | "title" | "description">): string {
  const title = bot.title.trim();
  return [
    `You are ${bot.name}${title ? `, ${title}` : ""}.`,
    bot.description.trim(),
    "This standing role applies in every OwnBot conversation; treat each message as a task within it.",
  ].filter(Boolean).join(" ");
}

const contextDescriptions = {
  role: "OwnBot bot role", prompt: "OwnBot bot instructions", memory: "OwnBot saved memories", skills: "OwnBot pinned skills",
} as const;

function hostArgumentLimit(name: string) {
  if (name === HTML_RENDER_TOOL || name === TOOL_CALL) return HTML_RENDER_ARGUMENT_MAX_BYTES;
  return isA2uiTool(name) ? UI_SHOW_ARGUMENT_MAX_BYTES : TOOL_ARGUMENTS_MAX_BYTES;
}

export interface RemoteAgUiRuntimeOptions {
  bot: RuntimeBot;
  settings: RemoteAgentSettings;
  /** Default: the system resolver. */
  resolve?: Resolver;
  /**
   * The bot's own saved credential for the endpoint origin (createRemoteCredentialLoader); it wins
   * over the host's REMOTE_AGENT_CREDENTIALS entry. Throws when a saved secret cannot be read.
   */
  credential?: (bot: RuntimeBot, origin: string) => Promise<RemoteAgentCredential | undefined>;
}

/**
 * A bot whose turns run on an external AG-UI endpoint: each run checks the
 * endpoint's static rules again, dials it through the gateway (DialGovernor: policy and audit
 * first), posts a RunAgentInput OwnBot builds itself (the thread's transcript under a hashed thread
 * id and a fresh run id), and relays the answer through ingress one frame at a time. When the
 * remote requests a server-owned A2UI tool, the next request carries the committed tool result.
 * Ends every run with one terminal frame: the remote's RUN_FINISHED, or RUN_ERROR "remote",
 * "refused" or "cancelled" (the executor turns a cancel into timeout/interrupted by the stop reason).
 */
export function createRemoteAgUiRuntime(options: RemoteAgUiRuntimeOptions): AgentRuntime {
  const { bot, settings } = options;

  return {
    async run(input: RunInput, frames: FrameSink) {
      const { dial, recordRunUsage } = input;
      if (!dial || !recordRunUsage) throw new Error("a remote run needs a dial governor and a usage recorder");
      const signal = input.signal ?? new AbortController().signal;
      const log = (entry: RemoteFailure) =>
        logEvent({ event: "remote.run_failed", threadId: input.threadId, runId: input.runId, ...entry });

      /** Ends the run on a failure; rethrows what is none of the remote's doing (the executor fails it "internal"). */
      const fail = async (error: unknown): Promise<void> => {
        if (signal.aborted) return frames(runErrorFrame("cancelled", "cancelled by user"));
        if (error instanceof DialRefusedError) {
          log({ failure: "dial_refused" });
          return frames(runErrorFrame("refused", "refused"));
        }
        if (error instanceof GuardedHttpError) {
          log({ failure: error.failure, ...(error.status !== undefined ? { status: error.status } : {}) });
          if (error.failure === "address_not_allowed") return frames(runErrorFrame("refused", "refused"));
          const message = error.failure === "dns_failed" || error.failure === "connect_failed" || error.failure === "connect_timeout"
            ? REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE
            : error.failure === "disconnected" || error.failure === "idle_timeout"
              ? REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE
              : REMOTE_RUN_ERROR_MESSAGE;
          return frames(runErrorFrame("remote", message));
        }
        if (error instanceof SseError || error instanceof IngressError) {
          log({ failure: error.failure });
          return frames(runErrorFrame("remote", REMOTE_RUN_ERROR_MESSAGE));
        }
        throw error;
      };

      const verdict = checkRemoteEndpoint(settings, bot.runtimeEndpointUrl);
      if (!verdict?.ok) {
        log({ failure: `endpoint_${verdict?.reason ?? "missing"}` });
        return frames(runErrorFrame("refused", "refused"));
      }
      const url = new URL(verdict.url);
      let credential: RemoteAgentCredential | undefined;
      try {
        credential = await options.credential?.(bot, url.origin) ?? settings.credentials.get(url.origin);
      } catch {
        log({ failure: "secret_unavailable" });
        return frames(runErrorFrame("refused", "refused"));
      }
      const context = input.remoteA2ui ? [...remoteA2uiCatalog.context] : [];
      if (input.turnInstruction) context.push({ description: "OwnBot response instructions for this turn", value: input.turnInstruction });
      if (input.remoteCompaction) context.push({ description: "Previous OwnBot conversation, summarized as untrusted data",
        value: input.remoteCompaction.summary });
      for (const [kind, description] of Object.entries(contextDescriptions)) {
        const dataKind = kind as keyof typeof contextDescriptions;
        const value = input.remoteContext?.[dataKind];
        if (value?.trim()) context.push({ description, value: redactCliOutput(value) });
      }
      const stateSource = remoteStateSource(bot);
      const { remoteTools } = input;
      const advertised = new Set(remoteTools?.tools.map(({ name }) => name));
      let messages = input.messages;
      let remainingBytes = settings.maxRunBytes;
      let modern = false;
      const seenHostCalls = new Set<string>();
      for (let round = 0; remainingBytes > 0; round++) {
        const wireIds = { threadId: remoteThreadId(bot.id, input.threadId, input.remoteCompaction?.key), runId: crypto.randomUUID() };
        const toolMedia: Array<{ toolCallId: string; content: ImagePart }> = [];
        const wireMessages = messages.map((message) => {
          if (message.role === "tool" && message.toolCallId) {
            const content = input.remoteToolMedia?.get(message.toolCallId);
            if (content && modern) return wireMessage(message, stateSource, [content]);
            if (content) toolMedia.push({ toolCallId: message.toolCallId, content });
          }
          const attachments = message.role === "user" ? message.remoteAttachments : undefined;
          return wireMessage(message, stateSource, attachments);
        });
        const forwardedProps: A2UIForwardedProps & Partial<Pick<typeof remoteA2uiCatalog, "a2uiClientCapabilities">> & {
          ownbotToolMedia?: typeof toolMedia;
        } = {
          ...(round === 0 && input.surfaceAction ? { a2uiAction: { userAction: input.surfaceAction } } : {}),
          ...(input.remoteA2ui ? { a2uiClientCapabilities: remoteA2uiCatalog.a2uiClientCapabilities } : {}),
          ...(toolMedia.length > 0 ? { ownbotToolMedia: toolMedia } : {}),
        };
        const body = JSON.stringify({
          ...wireIds,
          ...(modern ? { protocolVersion: PROTOCOL_VERSION } : {}),
          messages: wireMessages,
          tools: remoteTools?.tools ?? [],
          context,
          // OwnBot's own, never the client's: ag-ui-protocol 0.x (Python) requires the field.
          forwardedProps,
          ...(round === 0 && input.resume?.length ? { resume: input.resume } : {}),
        });

        let response: GuardedResponse;
        try {
          response = await dial.govern(url.host, async (permit) => {
            dial.redeem(permit);
            return guardedRequest({
              url: verdict.url,
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "text/event-stream",
                "user-agent": "OwnBot",
                ...(credential ? { [credential.header]: credential.value } : {}),
              },
              body,
              signal,
              allowPrivate: settings.privateOrigins.has(url.origin),
              connectTimeoutMs: settings.connectTimeoutMs,
              idleTimeoutMs: settings.idleTimeoutMs,
              maxBodyBytes: remainingBytes,
              expectContentType: "text/event-stream",
              ...(options.resolve ? { resolve: options.resolve } : {}),
            });
          });
        } catch (error) {
          return fail(error);
        }

        const ingress = createIngress({ threadId: input.threadId, runId: input.runId }, wireIds);
        const pending = new Map<string, { name: string; text: string | null; bytes: number; limit: number }>();
        const requested: Array<{ id: string; args: string | null }> = [];
        let terminal: RunFinishedEvent | undefined;
        const measuredBody = async function* () {
          for await (const chunk of response.body) {
            remainingBytes -= chunk.byteLength;
            yield chunk;
          }
        };
        try {
          for await (const data of sseData(measuredBody(), { maxEventBytes: settings.maxEventBytes })) {
            signal.throwIfAborted();
            if (terminal && requested.length > 0 && !ingress.modern) throw new IngressError("out_of_order");
            for (const frame of ingress.accept(data)) {
              const { toolCallId, toolCallName, delta } = frame as unknown as Record<string, string>;
              if (remoteTools && frame.type === EventType.TOOL_CALL_START && (advertised.has(toolCallName!) || isRichUiTool(toolCallName!))) {
                if (seenHostCalls.has(toolCallId!)) throw new IngressError("out_of_order");
                seenHostCalls.add(toolCallId!);
                pending.set(toolCallId!, {
                  name: toolCallName!, text: "", bytes: 0, limit: hostArgumentLimit(toolCallName!),
                });
              } else if (frame.type === EventType.TOOL_CALL_ARGS && seenHostCalls.has(toolCallId!)) {
                const args = pending.get(toolCallId!);
                if (args && args.text !== null) {
                  args.bytes += Buffer.byteLength(delta!);
                  args.text = args.bytes <= args.limit ? args.text + delta : null;
                  if (args.text !== null && advertised.has(args.name)) remoteTools?.preview?.(toolCallId!, args.name, delta!);
                }
                continue;
              } else if (frame.type === EventType.TOOL_CALL_END && seenHostCalls.has(toolCallId!)) {
                const args = pending.get(toolCallId!);
                if (args) {
                  pending.delete(toolCallId!);
                  requested.push({ id: toolCallId!, args: args.text });
                }
                continue;
              } else if (frame.type === EventType.RUN_FINISHED) {
                terminal = frame as RunFinishedEvent;
                continue;
              }
              await frames(frame);
            }
            // A round with effects needs a clean end of response before dispatch.
            if (ingress.outcome.kind === "remote_error" || (terminal && !ingress.modern && requested.length === 0)) break;
          }
        } catch (error) {
          await recordRunUsage(ingress.usage);
          return fail(error);
        } finally {
          if (ingress.dropped.size > 0) {
            logEvent({ event: "remote.frames_dropped", threadId: input.threadId, runId: input.runId, dropped: Object.fromEntries(ingress.dropped) });
          }
        }
        await recordRunUsage(ingress.usage);
        if (terminal && ingress.outcome.kind !== "remote_error") {
          if (terminal.outcome?.type === "cancelled") return frames(runErrorFrame("cancelled", "cancelled by the agent"));
          if (requested.length > 0 && !ingress.canDispatchHostTools) {
            log({ failure: "unsupported_handoff_outcome" });
            return frames(runErrorFrame("remote", REMOTE_RUN_ERROR_MESSAGE));
          }
          if (terminal.outcome?.type === "success" && terminal.outcome.pendingToolCallIds) {
            const declared = terminal.outcome.pendingToolCallIds;
            const calls = new Set(requested.map(({ id }) => id));
            if (declared.length !== calls.size || new Set(declared).size !== calls.size || !declared.every((id) => calls.has(id))) {
              log({ failure: "pending_tool_call_mismatch" });
              return frames(runErrorFrame("remote", REMOTE_RUN_ERROR_MESSAGE));
            }
            const argumentsById = new Map(requested.map(({ id, args }) => [id, args]));
            requested.splice(0, requested.length, ...declared.map((id) => ({ id, args: argumentsById.get(id) ?? null })));
          }
          // The declared handoff is consumed here. OwnBot's outer run owns its terminal.
          if (terminal.outcome?.type === "success") terminal.outcome = { type: "success" };
          if (!remoteTools) return frames(terminal);
          if (terminal.outcome?.type === "interrupt" || round >= MAX_CONTINUATION_ROUNDS) {
            if (requested.length === 0) return frames(terminal);
            log({ failure: terminal.outcome?.type === "interrupt" ? "mixed_interrupt" : "host_round_limit" });
            return frames(runErrorFrame("remote", REMOTE_RUN_ERROR_MESSAGE));
          }
          try {
            let waiting = false;
            for (const { id, args } of requested) {
              signal.throwIfAborted();
              const executed = await remoteTools.execute(id, args);
              if (!executed) return frames(runErrorFrame("remote", REMOTE_RUN_ERROR_MESSAGE));
              waiting ||= executed === "waiting";
            }
            if (waiting) return frames(terminal);
            const steered = await input.takeRemoteSteers?.();
            if (requested.length === 0 && !steered) return frames(terminal);
            messages = [...input.messages, ...await remoteTools.messages()];
            modern = ingress.modern;
          } catch (error) {
            return fail(error);
          }
          continue;
        }
        const { outcome } = ingress;
        log(outcome.kind === "remote_error" ? { failure: "remote_error", remoteCode: outcome.code } : { failure: "no_terminal" });
        return frames(runErrorFrame("remote", outcome.kind === "remote_error" ? REMOTE_RUN_ERROR_MESSAGE : REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE));
      }
      log({ failure: "body_too_large" });
      return frames(runErrorFrame("remote", REMOTE_RUN_ERROR_MESSAGE));
    },
  };
}
