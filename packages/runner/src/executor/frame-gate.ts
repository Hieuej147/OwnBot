import { createHash } from "node:crypto";
import { EventType, type ActivitySnapshotEvent, type BaseEvent } from "@ag-ui/core";
import { A2UI_ACTIVITY, A2UI_PREVIEW_ACTIVITY, PLAN_ACTIVITY, PlanActivitySchema, PROVIDER_RETRY_EVENT, ProviderRetrySchema, providerRunErrorMessage, remoteRunErrorMessage, HTML_RENDER_TOOL, TOOL_CALL, UI_CLOSE_TOOL, UI_SHOW_TOOL, UI_UPDATE_TOOL, UiShowResultSchema, isRichUiTool, isA2uiTombstone, readA2uiActivity, readA2uiSurfaceInput, type InternalMessageRole, type UiShowInput, type UiShowResult, PROVIDER_STATE_MAX_BYTES, TOOL_RESULT_MAX_BYTES } from "@ownbot/contracts";
import { canonicalJson, readProviderState } from "@ownbot/core";
import type { PendingRemoteApproval, RemoteResumed, ResumedCall } from "@ownbot/db";
import { approvalInterrupt } from "../agui/interrupts.ts";
import { createNativeA2uiStream } from "../agui/native-a2ui.ts";
import type { FrameGateLimits } from "../env.ts";
import { logEvent } from "../logging/logger.ts";
import { truncateUtf8 } from "../tools/governed.ts";
import { FrameRefusedError } from "./run-errors.ts";
import type { ExecuteRunInput } from "./run-executor.ts";
import { remoteStateSource } from "./runtime-registry.ts";

const fieldOf = (frame: BaseEvent, name: string): string => (frame as unknown as Record<string, string>)[name]!;

/** Deepest subagent nesting a run may open; @assistant-ui/react-ag-ui 0.0.66 nests no deeper (MAX_SUBAGENT_DEPTH). */
const MAX_SUBAGENT_DEPTH = 16;

export function createFrameGate(options: {
  thread: ExecuteRunInput["thread"];
  bot: ExecuteRunInput["bot"];
  runId: string;
  remote: boolean;
  limits: FrameGateLimits;
  resumed: readonly ResumedCall[];
  remoteAnswers: readonly RemoteResumed[];
  now: () => number;
  uuid: () => string;
  approvalTtlHours: number;
  getRemoteSurface?: (remoteSurfaceId: string) => Promise<"closed" | { receipt: UiShowResult; input: UiShowInput } | undefined>;
  isRemoteHostTool?: (toolName: string) => boolean;
}) {
  const { thread, bot, runId, remote, limits, resumed, remoteAnswers, now, uuid, approvalTtlHours } = options;
  const reasoningMessageIds = new Set<string>();
  // Spans whose id names no message (yet): they count against maxMessages like a message.
  const reasoningSpanIds = new Set<string>();
  // Messages this run inserted, with their role.
  const runMessages = new Map<string, InternalMessageRole | "reasoning">();
  // The thread's message ids when the run started (its user messages included): a runtime never
  // writes one of them again. Read once the run's user messages are in.
  let threadMessageIds: ReadonlySet<string> = new Set();
  // A remote run: the tool calls of the thread's earlier runs (read with threadMessageIds). The
  // agent may start one of them again only when it is the call of an approval this run answers
  // (ag-ui-langgraph re-sends it before its result); that call's START/ARGS/END are dropped.
  let threadToolCallIds: ReadonlySet<string> = new Set();
  let threadSubagents: ReadonlySet<string> = new Set();
  const replayedToolCalls = new Set<string>();
  // Tool calls a MESSAGES_SNAPSHOT of the run added (their message and name); their results are the run's too.
  const snapshotToolCalls = new Map<string, { messageId: string; name: string }>();
  // The activities the executor opened for its local tool calls (reportCommand), by activity id:
  // the call each shows, whether its snapshot was admitted, and whether that call's result came
  // (no activity frame of the call is written after it). Nothing else may send ACTIVITY_*.
  const activities = new Map<string, { toolCallId: string; open: boolean }>();
  const resultsSent = new Set<string>();
  // A remote run: the first result of each of its calls (and of the calls its answers are about),
  // by tool call id. An agent may list a result again (ag-ui-langgraph streams it under the call's
  // id, then lists it in its snapshot under another): only the first is kept.
  const toolResults = new Map<string, { messageId: string; content: unknown }>();
  /**
   * Whether a remote's result for `toolCallId` (in message `messageId`) is kept: the first one, or
   * the same message again; a later one in another message is a duplicate, logged and dropped.
   * Only calls of this run or answered by it; nothing else of the thread is looked up.
   */
  const firstToolResult = (
    toolCallId: string,
    result: { messageId: string; content: unknown },
    source: "stream" | "snapshot",
    runCalls: ReadonlySet<string> = new Set(),
  ): boolean => {
    if (!remote) return true;
    const ofRun =
      runCalls.has(toolCallId) ||
      toolCalls.has(toolCallId) ||
      snapshotToolCalls.has(toolCallId) ||
      remoteAnswers.some((answer) => answer.toolCallId === toolCallId);
    if (!ofRun) return true;
    const first = toolResults.get(toolCallId);
    if (!first) {
      toolResults.set(toolCallId, result);
      return true;
    }
    if (first.messageId === result.messageId) return true;
    logEvent({
      event: "remote.duplicate_tool_result",
      threadId: thread.id,
      runId,
      // The agent's id, hashed: its own ids are not logged.
      toolCallIdHash: createHash("sha256").update(toolCallId).digest("hex").slice(0, 12),
      source,
      sameContent: JSON.stringify(first.content) === JSON.stringify(result.content),
    });
    return false;
  };
  // Subagents the run opened, by id: how deep each is nested, and where it hangs.
  const subagents = new Map<string, { depth: number; parentSubagentRunId?: string; parentToolCallId?: string }>();
  // The external agent's approvals a remote run ends with (set by the gate on its RUN_FINISHED).
  let remoteInterruption: PendingRemoteApproval[] = [];
  // The run's tool calls in start order.
  const toolCalls = new Map<string, { name: string; parentMessageId: string }>();
  const readNativeA2ui = createNativeA2uiStream();
  const hostTool = (name: string) => isRichUiTool(name) || options.isRemoteHostTool?.(name) === true;

  const messageCount = () => runMessages.size + reasoningMessageIds.size + reasoningSpanIds.size;

  /** A message id the runtime may give a new message: not the thread's, not the run's, within the run's limit. */
  const admitNewMessage = (id: string): void => {
    if (threadMessageIds.has(id) || runMessages.has(id) || reasoningMessageIds.has(id) || reasoningSpanIds.has(id)) throw new FrameRefusedError("duplicate_message_id");
    if (messageCount() >= limits.maxMessages) throw new FrameRefusedError("too_many_messages");
  };

  async function admitRemoteA2ui(frame: BaseEvent, richUi: boolean) {
    if (!remote || !richUi || bot.richUi === "off") return { status: "dropped", reason: "rich_ui_unavailable" } as const;
    const callId = uuid();
    const read = readNativeA2ui(frame, {
      surfaceId: uuid(), anchorMessageId: callId, toolCallId: callId, botName: bot.name ?? "Assistant",
    });
    if ("unchanged" in read) return { status: "unchanged" } as const;
    if ("reason" in read) return { status: "dropped", reason: read.reason } as const;
    const { input, remoteSurfaceId } = read;
    const previous = await options.getRemoteSurface?.(remoteSurfaceId);
    if (previous === "closed") return { status: "dropped", reason: "surface_closed" } as const;
    if (previous && canonicalJson(previous.input) === canonicalJson(input)) {
      read.committed();
      return { status: "unchanged" } as const;
    }
    if (toolCalls.size >= limits.maxToolCalls || messageCount() + 2 > limits.maxMessages) {
      return { status: "dropped", reason: "run_limit" } as const;
    }

    const args = previous ? {
      input, surfaceId: previous.receipt.surfaceId, expectedRevision: previous.receipt.revision,
    } : input;
    return {
      status: "ready", callId, name: previous ? UI_UPDATE_TOOL : UI_SHOW_TOOL, args,
      remoteSurfaceId, committed: read.committed,
    } as const;
  }

  /**
   * Provider state: kept about a call of this run or a tool message of this run,
   * rebuilt from its own fields. Its source is the bot's endpoint origin for a remote runtime (never
   * anything the remote sent), the one the built-in runtime stamped otherwise. Anything else, or a
   * value over PROVIDER_STATE_MAX_BYTES, is dropped and logged: it never fails the run.
   */
  const admitProviderState = (fields: Record<string, unknown>): BaseEvent | null => {
    const { subtype, entityId, encryptedValue } = fields;
    const bytes = typeof encryptedValue === "string" ? Buffer.byteLength(encryptedValue, "utf8") : 0;
    const dropped = (reason: "too_large" | "unknown_target" | "invalid"): null => {
      logEvent({ event: "provider_state.dropped", threadId: thread.id, runId, reason, bytes });
      return null;
    };
    const ownbot = (fields.metadata as { ownbot?: { source?: unknown; skillsDigest?: unknown } } | undefined)?.ownbot;
    const source = remote ? remoteStateSource(bot) : ownbot?.source;
    const state = readProviderState({
      target: { kind: "message" }, source, value: encryptedValue, skillsDigest: remote ? undefined : ownbot?.skillsDigest,
    });
    if (!state || typeof entityId !== "string") return dropped("invalid");
    const known = state.source.kind === "cli"
      ? bot.runtimeKind === "cli" && bot.provider === state.source.provider && subtype === "message" && runMessages.get(entityId) === "assistant"
      : subtype === "tool-call"
      ? toolCalls.has(entityId) || snapshotToolCalls.has(entityId)
      : subtype === "message" && runMessages.get(entityId) === "tool";
    if (!known) return dropped("unknown_target");
    if (bytes > PROVIDER_STATE_MAX_BYTES) return dropped("too_large");
    return {
      type: EventType.REASONING_ENCRYPTED_VALUE,
      subtype,
      entityId,
      encryptedValue,
      metadata: { ownbot: { source: state.source, ...(state.skillsDigest ? { skillsDigest: state.skillsDigest } : {}) } },
    } as BaseEvent;
  };

  /**
   * The frame gate, for every runtime: what a frame would write is checked
   * against the run and its thread before anything of it is written. Returns the frame to write
   * (a snapshot keeps only what the run may write; a tool result is cut to TOOL_RESULT_MAX_BYTES),
   * null to drop it; throws FrameRefusedError to fail the run. The ingress of a remote runtime has
   * already checked each frame's shape and the order of the stream.
   */
  const admit = (frame: BaseEvent, ownUiResult = false): BaseEvent | null => {
    const fields = frame as unknown as Record<string, unknown>;
    switch (frame.type) {
      case EventType.CUSTOM: {
        if (fields.name !== PROVIDER_RETRY_EVENT) return frame;
        if (remote) return null;
        const retry = ProviderRetrySchema.safeParse(fields.value);
        return retry.success ? { type: EventType.CUSTOM, name: PROVIDER_RETRY_EVENT, value: retry.data } as BaseEvent : null;
      }
      case EventType.RUN_ERROR:
        if (fields.code === "provider") return { ...frame, message: providerRunErrorMessage(fields.message) } as BaseEvent;
        if (fields.code === "remote") return { ...frame, message: remoteRunErrorMessage(fields.message) } as BaseEvent;
        return frame;
      case EventType.REASONING_START:
        admitNewMessage(fieldOf(frame, "messageId"));
        reasoningSpanIds.add(fieldOf(frame, "messageId"));
        return frame;
      case EventType.REASONING_MESSAGE_START: {
        const messageId = fieldOf(frame, "messageId");
        // A span and its message may share an id: counted once, as the message.
        const ownSpan = reasoningSpanIds.delete(messageId);
        try {
          admitNewMessage(messageId);
        } catch (error) {
          if (ownSpan) reasoningSpanIds.add(messageId);
          throw error;
        }
        reasoningMessageIds.add(messageId);
        return frame;
      }
      case EventType.TEXT_MESSAGE_START:
        // A run writes as the assistant only: a user or system message would put words in another's mouth.
        if (fields.role !== "assistant") throw new FrameRefusedError("role_not_allowed");
        admitNewMessage(fieldOf(frame, "messageId"));
        return frame;
      case EventType.TOOL_CALL_START: {
        const toolCallId = fieldOf(frame, "toolCallId");
        // Started again: nothing new (as the client reducer does).
        if (toolCalls.has(toolCallId)) return null;
        if (threadToolCallIds.has(toolCallId)) {
          // A call of an earlier run: only the one an answered approval is about, and then it is
          // the original call; its result below attaches to it.
          if (!remoteAnswers.some((answer) => answer.toolCallId === toolCallId)) throw new FrameRefusedError("earlier_tool_call");
          replayedToolCalls.add(toolCallId);
          return null;
        }
        if (toolCalls.size >= limits.maxToolCalls) throw new FrameRefusedError("too_many_tool_calls");
        // Without a parent the call opens a message of its own id (core projectMessages, the client reducer).
        const parent = (fields.parentMessageId as string | undefined) ?? toolCallId;
        const role = runMessages.get(parent);
        if (role === undefined) admitNewMessage(parent);
        else if (role !== "assistant") throw new FrameRefusedError("parent_not_assistant");
        return frame;
      }
      case EventType.TOOL_CALL_RESULT: {
        const toolCallId = fieldOf(frame, "toolCallId");
        if (remote && !ownUiResult && (hostTool(toolCalls.get(toolCallId)?.name ?? "") ||
          resumed.some((answer) => answer.toolCallId === toolCallId))) return null;
        const answered = [...resumed, ...remoteAnswers].some((call) => call.toolCallId === toolCallId) ||
          remoteAnswers.some((answer) => answer.parentToolCallId === toolCallId);
        if (!toolCalls.has(toolCallId) && !snapshotToolCalls.has(toolCallId) && !answered) {
          throw new FrameRefusedError("unknown_tool_call");
        }
        const content = fieldOf(frame, "content");
        if (!firstToolResult(toolCallId, { messageId: fieldOf(frame, "messageId"), content }, "stream")) return null;
        admitNewMessage(fieldOf(frame, "messageId"));
        resultsSent.add(toolCallId);
        if (Buffer.byteLength(content, "utf8") <= TOOL_RESULT_MAX_BYTES) return frame;
        const ownbot = (fields.metadata as { ownbot?: object } | undefined)?.ownbot;
        return {
          ...frame,
          content: truncateUtf8(content, TOOL_RESULT_MAX_BYTES),
          metadata: { ownbot: { ...ownbot, error: "truncated" } },
        } as BaseEvent;
      }
      case EventType.MESSAGES_SNAPSHOT: {
        // Only what the run itself writes: its own messages (same role) and new assistant or tool
        // messages; the user's words, system prompts and earlier turns are never replaced.
        const kept: Array<Record<string, unknown>> = [];
        const seen = new Set<string>();
        let added = 0;
        const hostAnchors = remote ? new Set([...toolCalls.values()].filter(({ name }) => hostTool(name)).map(({ parentMessageId }) => parentMessageId)) : undefined;
        const messages = ((fields.messages as Array<Record<string, unknown>>) ?? []).filter((message) => {
          if (!remote) return true;
          if (message.role === "tool") return !hostTool(toolCalls.get(String(message.toolCallId))?.name ?? "") &&
            !resumed.some((answer) => answer.toolCallId === message.toolCallId);
          const calls = message.toolCalls as Array<{ function: { name: string } }> | undefined;
          return !hostAnchors?.has(String(message.id)) && !calls?.some(({ function: fn }) => hostTool(fn.name));
        });
        // Calls this snapshot itself adds count as the run's, for the results it lists with them.
        const snapshotCalls = new Set(
          messages.flatMap((message) =>
            message.role === "assistant" && typeof message.id === "string" && !threadMessageIds.has(message.id)
              ? ((message.toolCalls as Array<{ id: string }> | undefined) ?? []).map((call) => call.id)
              : [],
          ),
        );
        for (const message of messages) {
          const { id, role } = message;
          if (typeof id !== "string" || (role !== "assistant" && role !== "tool") || seen.has(id)) continue;
          const own = runMessages.get(id);
          if (own !== undefined ? own !== role : threadMessageIds.has(id)) continue;
          if (
            role === "tool" &&
            typeof message.toolCallId === "string" &&
            !firstToolResult(message.toolCallId, { messageId: id, content: message.content }, "snapshot", snapshotCalls)
          ) {
            continue;
          }
          if (own === undefined && runMessages.size + reasoningMessageIds.size + ++added > limits.maxMessages) {
            throw new FrameRefusedError("too_many_messages");
          }
          seen.add(id);
          kept.push(message);
        }
        if (kept.length === 0) return null;
        return { ...frame, messages: kept } as BaseEvent;
      }
      case EventType.TOOL_CALL_ARGS:
      case EventType.TOOL_CALL_END:
        return replayedToolCalls.has(fieldOf(frame, "toolCallId")) ? null : frame;
      case EventType.ACTIVITY_SNAPSHOT:
      case EventType.ACTIVITY_DELTA: {
        // Native remote snapshots are consumed by admitRemoteA2ui before the generic frame path.
        // Here only the local command reporter can send activity, up to its call's result.
        if (fields.activityType === A2UI_ACTIVITY || fields.activityType === A2UI_PREVIEW_ACTIVITY) throw new FrameRefusedError("unknown_activity");
        // A plan is a whole snapshot, from the CLI runner or a remote agent; it has no deltas.
        if (fields.activityType === PLAN_ACTIVITY) {
          if (frame.type !== EventType.ACTIVITY_SNAPSHOT || !PlanActivitySchema.safeParse((frame as unknown as { content?: unknown }).content).success) throw new FrameRefusedError("unknown_activity");
          return frame;
        }
        const activity = activities.get(fieldOf(frame, "messageId"));
        if (remote || !activity) throw new FrameRefusedError("unknown_activity");
        if (resultsSent.has(activity.toolCallId)) return null;
        if (frame.type === EventType.ACTIVITY_SNAPSHOT) activity.open = true;
        return activity.open ? frame : null;
      }
      case EventType.REASONING_ENCRYPTED_VALUE:
        return admitProviderState(fields);
      case EventType.SUBAGENT_STARTED: {
        const id = fieldOf(frame, "subagentRunId");
        if (subagents.has(id)) throw new FrameRefusedError("duplicate_subagent");
        const parentToolCallId = fields.parentToolCallId as string | undefined;
        if (threadSubagents.has(id) && !remoteAnswers.some((answer) =>
          answer.subagentRunId === id && answer.parentToolCallId === parentToolCallId)) {
          throw new FrameRefusedError("earlier_subagent");
        }
        if (subagents.size >= limits.maxSubagents) throw new FrameRefusedError("too_many_subagents");
        const parent = fields.parentSubagentRunId as string | undefined;
        const parentDepth = parent === undefined ? 0 : subagents.get(parent)?.depth;
        if (parentDepth === undefined) throw new FrameRefusedError("unknown_subagent");
        if (parentDepth + 1 > MAX_SUBAGENT_DEPTH) throw new FrameRefusedError("subagent_too_deep");
        subagents.set(id, {
          depth: parentDepth + 1,
          ...(parent !== undefined ? { parentSubagentRunId: parent } : {}),
          ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
        });
        return frame;
      }
      case EventType.RUN_FINISHED: {
        // A remote agent stops for its own approvals: each becomes OwnBot's
        // interrupt about a call of this run, asked the way OwnBot asks; the agent's id stays here.
        const outcome = fields.outcome as { type?: string; interrupts?: Array<Record<string, unknown>> } | undefined;
        if (!remote || ownUiResult || outcome?.type !== "interrupt") return frame;
        const ttl = now() + approvalTtlHours * 3_600_000;
        remoteInterruption = (outcome.interrupts ?? []).map((raw) => {
          const toolCallId = raw.toolCallId as string;
          const call = toolCalls.get(toolCallId);
          const anchorMessageId = call?.parentMessageId ?? snapshotToolCalls.get(toolCallId)?.messageId;
          if (anchorMessageId === undefined) throw new FrameRefusedError("unknown_tool_call");
          const until = typeof raw.expiresAt === "string" ? Date.parse(raw.expiresAt) : Number.NaN;
          const subagentRunId = raw.subagentRunId as string | undefined;
          const subagent = subagentRunId === undefined ? undefined : subagents.get(subagentRunId);
          return {
            interruptId: uuid(),
            remoteInterruptId: raw.id as string,
            toolCallId,
            anchorMessageId,
            expiresAt: new Date(Number.isFinite(until) ? Math.min(until, ttl) : ttl),
            ...(subagentRunId !== undefined ? { subagentRunId } : {}),
            ...(subagent?.parentSubagentRunId ? { parentSubagentRunId: subagent.parentSubagentRunId } : {}),
            ...(subagent?.parentToolCallId ? { parentToolCallId: subagent.parentToolCallId } : {}),
          };
        });
        if (new Set(remoteInterruption.map((approval) => approval.remoteInterruptId)).size !== remoteInterruption.length) {
          throw new FrameRefusedError("duplicate_interrupt");
        }
        return {
          type: EventType.RUN_FINISHED,
          threadId: fieldOf(frame, "threadId"),
          runId: fieldOf(frame, "runId"),
          outcome: {
            type: "interrupt",
            interrupts: remoteInterruption.map((approval) =>
              approvalInterrupt({
                id: approval.interruptId,
                kind: "remote_approval",
                botId: thread.botId,
                threadId: thread.id,
                runId,
                toolCallId: approval.toolCallId,
                toolName: toolCalls.get(approval.toolCallId)?.name ?? snapshotToolCalls.get(approval.toolCallId)!.name,
                expiresAt: approval.expiresAt,
                subagentRunId: approval.subagentRunId,
                parentSubagentRunId: approval.parentSubagentRunId,
                parentToolCallId: approval.parentToolCallId,
              }),
            ),
          },
        } as BaseEvent;
      }
      default:
        return frame;
    }
  };

  function admitUiSurface(frame: ActivitySnapshotEvent, result: BaseEvent): BaseEvent {
    const surface = readA2uiActivity(frame);
    const toolCallId = fieldOf(result, "toolCallId");
    const call = toolCalls.get(toolCallId);
    const receipt = UiShowResultSchema.safeParse(JSON.parse(fieldOf(result, "content")));
    const mutation = surface && "mutationToolCallId" in surface ? surface.mutationToolCallId : undefined;
    const tool = surface && ("htmlPage" in surface ? HTML_RENDER_TOOL : surface.closed ? UI_CLOSE_TOOL : mutation ? UI_UPDATE_TOOL : UI_SHOW_TOOL);
    if (!surface || !call || !resultsSent.has(toolCallId) || !receipt.success || receipt.data.surfaceId !== surface.surfaceId ||
      receipt.data.revision !== surface.revision || (remote && !isRichUiTool(call.name) && call.name !== TOOL_CALL) ||
      (call.name !== tool && call.name !== TOOL_CALL) ||
      (mutation ? mutation !== toolCallId || surface.revision <= 1
        : surface.toolCallId !== toolCallId || surface.anchorMessageId !== call.parentMessageId || surface.revision !== 1) ||
      ("a2ui_operations" in surface && !(surface.closed ? isA2uiTombstone(surface) : readA2uiSurfaceInput(surface)))) {
      throw new FrameRefusedError("invalid_a2ui_surface");
    }
    return frame;
  }

  return {
    admit, admitRemoteA2ui, admitUiSurface, runMessages, reasoningMessageIds, snapshotToolCalls, activities, toolCalls,
    get remoteInterruption() { return remoteInterruption; },
    setThreadSnapshot(messages: ReadonlySet<string>, calls: ReadonlySet<string>, subagents: ReadonlySet<string>) {
      threadMessageIds = messages;
      threadToolCallIds = calls;
      threadSubagents = subagents;
    },
  };
}
