import { withInboundPayload } from "./inbound-payload.ts";
import type { ActionGateway, ActionScope } from "@ownbot/adapter-kit";
import { type InternalMessageRole, PROVIDER_ACTIVITY_TOOL, isRichUiTool, storedCallTarget } from "@ownbot/contracts";
import { isSubagentMessage, readMessageContent, toAgUiMessage } from "@ownbot/core";
import { type RemoteResumed, checkMessagingRunSource, executionThreadChannel, findMemberBot, getAccessibleBot, getChannelForUser,
  insertUsageRecord, loadMessages, withRunLease } from "@ownbot/db";
import { createActionGateway, createDbAuditStore, createDbPolicySource } from "../gateway/gateway.ts";
import { describeIncomingAttachments, remoteAttachmentParts } from "../services/attachment-delivery.ts";
import type { RemoteDataKind } from "../env.ts";
import type { GovernedToolSet } from "../tools/governed.ts";
import type { RemoteResume, RunInput, RunMessage } from "./agent-runtime.ts";
import { remoteDial } from "./remote-runtime.ts";
import type { ExecuteRunInput, RunExecutorDeps } from "./run-executor.ts";
import { branchTo } from "./run-history.ts";
import { type UsageWriter, createRunUsageRecorder, createUsageRecorder } from "./usage-recorder.ts";

export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content && typeof content === "object" && "text" in content) {
    const text = (content as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  return "";
}

type StoredRow = { id: string; role: string; content: unknown; runId?: string | null };

/**
 * A stored message as the runtime reads it: text, the tool call fields (core toAgUiMessage), and
 * its provider state, which a runtime sends back only to the source that gave it.
 */
export function toRunMessage(row: StoredRow): RunMessage {
  const message = toAgUiMessage(row);
  const { providerState, botMessage, setup } = readMessageContent(row.content);
  const state = providerState !== undefined ? { providerState } : {};
  switch (message?.role) {
    case "assistant":
      return {
        id: row.id,
        role: "assistant",
        text: message.content,
        ...(row.runId ? { runId: row.runId } : {}),
        ...(message.toolCalls !== undefined ? { toolCalls: message.toolCalls } : {}),
        ...state,
      };
    case "tool":
      return {
        id: row.id,
        role: "tool",
        text: message.content,
        toolCallId: message.toolCallId,
        ...(message.error !== undefined ? { toolError: message.error } : {}),
        ...state,
      };
    case "user":
      return {
        id: row.id, role: "user", text: botMessage
          ? JSON.stringify({ type: "ownbot.bot_message", ...botMessage, text: message.content })
          : message.content,
        ...(setup ? { setup: true } : {}),
      };
    case "system":
      return { id: row.id, role: message.role, text: message.content };
    default:
      return { id: row.id, role: row.role as InternalMessageRole, text: messageText(row.content) };
  }
}

/** Keep display steps in thread history while excluding their calls and results from model input. */
export function runtimeMessages(rows: readonly StoredRow[]): RunMessage[] {
  const messages = rows.filter((row) => row.role !== "reasoning" && !isSubagentMessage(row)).map(toRunMessage);
  const activity = new Set(messages.flatMap((message) =>
    message.toolCalls?.filter((call) => call.function.name === PROVIDER_ACTIVITY_TOOL || isRichUiTool(storedCallTarget(call.function).name)).map((call) => call.id) ?? []));
  return messages.flatMap((message) => {
    if (message.role === "tool" && message.toolCallId && activity.has(message.toolCallId)) return [];
    if (!message.toolCalls?.some((call) => activity.has(call.id))) return [message];
    const toolCalls = message.toolCalls.filter((call) => !activity.has(call.id));
    return toolCalls.length || message.text || message.providerState?.length ? [{ ...message, toolCalls }] : [];
  });
}

export function createRunInput(options: {
  deps: RunExecutorDeps;
  input: ExecuteRunInput;
  actionScope: ActionScope;
  gateway: ActionGateway;
  verifyLease: ((scope: ActionScope) => Promise<void>) | undefined;
  remoteAnswers: readonly RemoteResumed[];
  signal: AbortSignal;
  remote: boolean;
  replayingUserTurn: boolean;
  remoteData?: ReadonlySet<RemoteDataKind> | undefined;
  tools: GovernedToolSet;
  offered: ReadonlySet<string>;
  toolInstructions: string;
}): Promise<RunInput> {
  const { deps, input, actionScope, gateway, verifyLease, remoteAnswers, signal, remote, tools, offered, toolInstructions } = options;
  const { db } = deps;
  const { thread, runId, actorId } = input;
  const scope = { threadId: thread.id, userId: actorId };

  /**
   * The run's input, read once the answers' results are in the thread. A CLI runtime gets the
   * bot's prompt, model and tools and books each LLM call; a remote one gets the transcript only,
   * dials through the gateway and books what the remote reports (one usage source per run).
   */
  const runInput = async (): Promise<RunInput> => {
    const usage = runUsage(deps, actionScope, { userId: actorId, botId: thread.botId, threadId: thread.id, runId });
    const history = await loadMessages(db, { ...scope, currentContext: true });
    const checkpoint = remote && thread.contextCompaction?.provider === "agui_remote" ? thread.contextCompaction : undefined;
    const compacted = checkpoint?.remote;
    const anchor = compacted && compacted.epoch === (input.bot.remoteSurfaceEpoch ?? 0)
      ? history.findIndex(({ id }) => id === compacted.afterMessageId) : -1;
    const historyMessages = runtimeMessages(history.slice(anchor + 1));
    const notice = input.taskReports?.notice === true;
    const messages: RunMessage[] = notice
      ? historyMessages.filter(({ role, setup, text }) => !setup && text.trim() && (role === "user" || role === "assistant"))
        .slice(-8).map(({ id, role, text }) => ({ id, role, text: text.slice(0, 600) }))
      : historyMessages;
    const base = {
      ...(input.userMessages.some(({ voice }) => voice)
        ? { turnInstruction: "The user is listening. Reply briefly and conversationally in the user's language. Avoid tables, code, and Markdown unless asked." } : {}),
      ...(notice ? { noTools: true as const } : {}),
      threadId: thread.id,
      runId,
      messages,
      signal: signal,
    };
    const incoming = options.replayingUserTurn ? [] : input.userMessages.filter((message) => message.attachments?.length);
    if (options.replayingUserTurn && input.webChat && !input.resume?.length) {
      const latest = branchTo(history, thread.headMessageId).filter((message) => message.role === "user").at(-1);
      if (latest) {
        const { text, attachments, botMessage, setup } = readMessageContent(latest.content);
        if (attachments?.length && !botMessage && !setup) incoming.push({ id: latest.id, text, attachments });
      }
    }
    if (incoming.length) {
      // A stored delivery authorizes the transfer. Explicit policy rules still apply to the write.
      const deliveryGateway = createActionGateway({ mode: "always_allow", policies: createDbPolicySource(db), audit: createDbAuditStore(db, deps.lease), verify: verifyLease });
      const byId = new Map(base.messages.map((message) => [message.id, message]));
      const shareFiles = remote && options.remoteData?.has("attachments");
      const store = deps.attachmentStorage?.store;
      const parts = shareFiles && store ? await remoteAttachmentParts(incoming.filter(({ id }) => byId.has(id)), {
        db, store, userId: actorId, signal,
      }) : undefined;
      for (const item of incoming) {
        const message = byId.get(item.id);
        if (!message) continue;
        const attached = parts?.get(item.id);
        if (attached?.length) message.remoteAttachments = attached.map(({ part }) => part);
        const files = await describeIncomingAttachments(item.attachments!, {
          db, storage: deps.attachmentStorage, gateway: deliveryGateway,
          scope: { ...actionScope, threadId: thread.id, runId }, signal, remote, workspaceAllowed: !remote || Boolean(shareFiles),
          sentParts: new Set(attached?.map(({ artifactId }) => artifactId)), provider: input.bot.provider ?? undefined,
        });
        message.text += `\n\n${files}`;
      }
    }
    if (remote) {
      // The person's answers go to the agent under its own ids, with the payload as the server checked it.
      const answers = new Map(input.resume?.map((entry) => [entry.interruptId.toLowerCase(), entry.entry]));
      const resume = remoteAnswers.map((answer): RemoteResume => {
        const payload = answers.get(answer.interruptId)?.payload;
        return answer.answer === "cancelled" || !payload
          ? { interruptId: answer.remoteInterruptId, status: "cancelled" }
          : { interruptId: answer.remoteInterruptId, status: "resolved", payload };
      });
      if (input.untrustedPayload) {
        const turn = [...base.messages].reverse().find((message) => message.role === "user");
        if (turn) turn.text = withInboundPayload(turn.text, input.untrustedPayload);
      }
      const stillAuthorized = deps.lease ? async () => {
        const bot = await getAccessibleBot(db, actionScope);
        if (!bot || bot.archivedAt || bot.runtimeKind !== "agui_remote" || bot.runtimeEndpointUrl !== input.bot.runtimeEndpointUrl) return false;
        if (input.bot.remoteSurfaceEpoch !== undefined && bot.remoteSurfaceEpoch !== input.bot.remoteSurfaceEpoch) return false;
        if (!await db.transaction((tx) => checkMessagingRunSource(tx, { ...scope, runId }))) return false;
        const group = await executionThreadChannel(db, scope);
        if (!group) return true;
        const channel = await getChannelForUser(db, { userId: actorId, channelId: group.channelId });
        return Boolean(channel && !channel.archivedAt && (await findMemberBot(db, { kind: "bot", userId: actorId, botId: bot.id }, group.channelId)).length);
      } : undefined;
      return { ...base, dial: remoteDial(gateway, actionScope, stillAuthorized), recordRunUsage: createRunUsageRecorder(usage), ...(resume.length > 0 ? { resume } : {}),
        ...(anchor >= 0 && checkpoint && compacted ? { remoteCompaction: { key: checkpoint.sessionId, summary: compacted.summary } } : {}),
        ...(input.surfaceAction ? { surfaceAction: input.surfaceAction } : {}) };
    }
    return {
      ...base,
      instructions: [input.bot.instructions, toolInstructions, actionScope.initiator === "routine" ? "If this routine has nothing to report, reply with exactly NO_RESPONSE." : ""].filter((text) => text.trim()).join("\n\n"),
      modelId: input.bot.modelId ?? undefined,
      thinkingLevel: input.thinkingLevel ?? input.bot.thinkingLevel ?? undefined,
      untrustedPayload: input.untrustedPayload,
      ...(offered.size > 0 ? { tools } : {}),
      recordLlmCall: createUsageRecorder(usage),
      beforeLlmCall: () => verifyLease?.(actionScope) ?? Promise.resolve(),
    };
  };

  return runInput();
}

/**
 * Where a run books what it spends on models: in the run's lease when it has one (a stopped run still
 * books what it already spent), else straight to the ledger.
 */
export function runUsage(
  deps: Pick<RunExecutorDeps, "db" | "lease" | "writeUsage">,
  actionScope: ActionScope,
  run: { userId: string; botId: string; threadId: string; runId: string },
): { write: UsageWriter; run: typeof run } {
  const { db, lease } = deps;
  return {
    write: lease
      ? (record) => withRunLease(db, lease, actionScope, async (tx) => {
        if (deps.writeUsage) await deps.writeUsage(record);
        else await insertUsageRecord(tx, record);
      }, { allowStop: true })
      : deps.writeUsage ?? ((record) => insertUsageRecord(db, record)),
    run,
  };
}

/** The person's latest words in a thread, for the reviewer: its last user messages, newest last. */
export async function latestRequest(db: RunExecutorDeps["db"], scope: { userId: string; threadId: string }): Promise<string> {
  const rows = await loadMessages(db, { ...scope, currentContext: true });
  return rows.filter((row) => row.role === "user").slice(-3).map((row) => messageText(row.content)).join("\n\n");
}
