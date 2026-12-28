import { withInboundPayload } from "./inbound-payload.ts";
import type { ActionGateway, ActionScope } from "@ownbot/adapter-kit";
import { computerTurnLane, type ContextCompactionState, type InternalMessageRole, utf8Bytes, PROVIDER_ACTIVITY_TOOL, isRichUiTool, storedCallTarget } from "@ownbot/contracts";
import { isSubagentMessage, readMessageContent, toAgUiMessage } from "@ownbot/core";
import { type EnabledSkill, type RemoteResumed, checkMessagingRunSource, executionThreadChannel, findMemberBot, getAccessibleBot, getChannelForUser,
  insertUsageRecord, loadMessages, withRunLease } from "@ownbot/db";
import { createActionGateway, createDbAuditStore, createDbPolicySource } from "../gateway/gateway.ts";
import { describeIncomingAttachments, remoteAttachmentParts } from "../services/attachment-delivery.ts";
import type { RemoteDataKind } from "../env.ts";
import { cliToolInstructions } from "../tools/cli-instructions.ts";
import type { GovernedToolSet } from "../tools/governed.ts";
import type { RemoteResume, RunInput, RunMessage } from "./agent-runtime.ts";
import { cliComputerProfile, type CliSandboxAccess } from "./cli-permissions.ts";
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

export function remoteCheckpointIndex(history: readonly StoredRow[], state: ContextCompactionState | null, epoch: number) {
  const remote = state?.provider === "agui_remote" ? state.remote : undefined;
  return remote?.epoch === epoch ? history.findIndex(({ id }) => id === remote.afterMessageId) : -1;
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
  pinnedSkills?: boolean;
  cliSandbox?: CliSandboxAccess;
  skills?: readonly EnabledSkill[];
  remoteEpoch?: number;
  autoCompact?: {
    threshold: number;
    summarize(messages: RunMessage[], afterMessageId: string, previous?: string): Promise<ContextCompactionState | undefined>;
  };
}): Promise<RunInput> {
  const { deps, input, actionScope, gateway, verifyLease, remoteAnswers, signal, remote, tools, offered, toolInstructions } = options;
  const { db } = deps;
  const guidance = [
    toolInstructions,
    actionScope.initiator === "routine" ? "If this routine has nothing to report, reply with exactly NO_RESPONSE." : "",
    remote ? cliToolInstructions(undefined, tools.tools) : "",
    remote && options.pinnedSkills ? "Pinned skills list how this bot should do certain work. When a request fits a skill's description, call read_skill with its skillId before you answer and follow the steps that fit the request. The list alone does not contain those steps." : "",
  ].filter((text) => text.trim()).join("\n\n");
  const { thread, runId, actorId } = input;
  const scope = { threadId: thread.id, userId: actorId };

  /**
   * The run's input, read once the answers' results are in the thread. A CLI runtime gets the
   * bot's prompt, model and tools and books each LLM call. The remote input carries the transcript
   * and host guidance, dials through the gateway, and books the usage the remote reports.
   */
  const runInput = async (): Promise<RunInput> => {
    const usage = runUsage(deps, actionScope, { userId: actorId, botId: thread.botId, threadId: thread.id, runId });
    const history = await loadMessages(db, { ...scope, currentContext: true });
    let checkpoint = remote && thread.contextCompaction?.provider === "agui_remote" ? thread.contextCompaction : null;
    let anchor = remoteCheckpointIndex(history, checkpoint, options.remoteEpoch ?? input.bot.remoteSurfaceEpoch ?? 0);
    let historyMessages = runtimeMessages(history.slice(anchor + 1));
    const { autoCompact } = options;
    if (autoCompact && historyMessages.reduce((bytes, message) => bytes + utf8Bytes(message.text) +
      (message.toolCalls?.reduce((sum, call) => sum + utf8Bytes(call.function.arguments), 0) ?? 0), 0) > autoCompact.threshold) {
      // Keep the new turn verbatim. The checkpoint is the last stored message before it.
      const incomingIds = new Set(input.userMessages.map(({ id }) => id));
      const turnStart = history.findIndex((message) => message.runId === runId || incomingIds.has(message.id));
      const afterMessage = turnStart > 0 ? history[turnStart - 1] : undefined;
      if (afterMessage && turnStart - 1 > anchor) {
        const compacted = await autoCompact.summarize(runtimeMessages(history.slice(anchor + 1, turnStart)),
          afterMessage.id, anchor >= 0 ? checkpoint?.remote?.summary : undefined);
        if (compacted) {
          checkpoint = compacted;
          anchor = turnStart - 1;
          historyMessages = runtimeMessages(history.slice(anchor + 1));
        }
      }
    }
    const compacted = checkpoint?.remote;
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
      const byId = new Map(base.messages.map((message) => [message.id, message]));
      const shareFiles = remote && options.remoteData?.has("attachments");
      const { cliSandbox, skills } = options;
      const storage = deps.attachmentStorage;
      const profile = cliSandbox ? cliComputerProfile(cliSandbox)
        : input.bot.provider ? { profile: "agent" as const, agentProvider: input.bot.provider } : {};
      // A stored delivery authorizes the workspace transfer. Explicit policy rules still apply.
      const delivery = remote ? undefined : {
        db, storage: storage && cliSandbox ? { ...storage, sandbox: cliSandbox.lifecycle } : storage,
        scope: { ...actionScope, threadId: thread.id, runId }, signal,
        gateway: createActionGateway({ mode: "always_allow", policies: createDbPolicySource(db), audit: createDbAuditStore(db, deps.lease), verify: verifyLease }),
        computer: { ...profile, skills, lane: computerTurnLane(input), runLease: deps.lease },
      };
      const store = storage?.store;
      const parts = shareFiles && store ? await remoteAttachmentParts(incoming.filter(({ id }) => byId.has(id)), {
        db, store, userId: actorId, signal,
      }) : undefined;
      for (const item of incoming) {
        const message = byId.get(item.id);
        if (!message) continue;
        const attached = parts?.get(item.id);
        if (attached?.length) message.remoteAttachments = attached.map(({ part }) => part);
        const files = await describeIncomingAttachments(item.attachments!, delivery ?? {
          shareFiles: Boolean(shareFiles), sentParts: new Set(attached?.map(({ artifactId }) => artifactId)),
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
      return { ...base, remoteContext: { guidance }, dial: remoteDial(gateway, actionScope, stillAuthorized), recordRunUsage: createRunUsageRecorder(usage), ...(resume.length > 0 ? { resume } : {}),
        ...(anchor >= 0 && checkpoint && compacted ? { remoteCompaction: { key: checkpoint.sessionId, summary: compacted.summary } } : {}),
        ...(input.surfaceAction ? { surfaceAction: input.surfaceAction } : {}) };
    }
    return {
      ...base,
      instructions: [input.bot.instructions, guidance].filter((text) => text.trim()).join("\n\n"),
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
