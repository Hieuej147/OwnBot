import { INTERNAL_RUN_ERROR_MESSAGE, MemoryChangeThreadEventSchema, RoutineThreadEventSchema, ChatQueueResponseSchema, TeachDraftCardSchema, type ThreadHistoryMessage, type ThreadHistoryQuery, type ThreadHistoryResponse, type RunActivitySource, type WireInterrupt, type ThreadRecord, type CreateThreadBody, type ExportFormat, type ThreadListQuery, type ThreadPage } from "@ownbot/contracts";
import { isSetupMessage, readMessageContent, toAgUiMessage, withoutSetupMessages } from "@ownbot/core";
import { A2uiSurfaceSchema, ARTIFACT_INLINE_MAX_BYTES, ContextCompactionMarkerSchema, RichUiSurfaceSchema, type A2uiActionRequest, contextCompactionWarning, htmlPageArtifactIds, isInlineArtifactMedia, providerCompaction, readA2uiSurfaceInput, resolveA2uiAction, richUiSurfaceHeader, storedCallTarget } from "@ownbot/contracts";
import type { ThreadReadStateBody } from "@ownbot/contracts";
import {
  type Db,
  type DbTransaction,
  type ReactionCount,
  type Thread,
  ThreadBusyError,
  addReaction,
  archiveThread,
  createThread,
  currentChannelTask,
  changeChatMessage,
  clearThreadContext,
  enqueueChatMessage,
  listPendingChatMessages,
  ensureLocalBotInbox,
  getAccessibleBot,
  getArtifacts,
  getChatReadPosition,
  getRunForThreadUser,
  getThreadForUser,
  getThreadTask,
  hasThreadRoutine,
  getThreadSurface,
  insertAuditEvent,
  isChannelExecutionThread,
  getThreadContextCompaction,
  listContextCompactionMarkers,
  listBotMailbox,
  viewAdmittedBotMessages,
  listReactionCounts,
  listMemoryChangeThreadEvents,
  listRoutineThreadEvents,
  listTaskReports,
  listExpiredThreadInterrupts,
  listThreadInterrupts,
  listThreadsForBot,
  listThreadsForUser,
  loadMessages,
  lockThreadForWrite,
  removeReaction,
  renameThread,
  runStartSeq,
  threadReadPosition,
  updateThreadReadState,
  withIdleChatContext,
} from "@ownbot/db";
import { approvalInterrupt } from "@ownbot/runner/agui/interrupts.ts";
import { toWireEvent } from "@ownbot/runner/agui/event-log.ts";
import { admitRun, wakeCommittedInteractiveRun } from "@ownbot/runner/executor/admit-run.ts";
import { argumentsFingerprint } from "@ownbot/runner/tools/fingerprint.ts";
import { messageText, type RunRequestService } from "./run-history.ts";
import { exportFilename, transcriptJson, transcriptMarkdown } from "./thread-export.ts";
import type { createArtifactService } from "./artifacts.ts";
import { threadSkillLearning } from "./skill-learning.ts";

export class ThreadError extends Error {
  constructor(readonly code: "not_found" | "bot_archived" | "thread_archived" | "thread_inbox" | "thread_idle" | "message_conflict" | "message_not_queued" | "steer_unavailable" | "compaction_unsupported" |
    "stale_surface" | "unknown_action" | "invalid_action_values" | "idempotency_conflict" | "invalid_body") {
    super(code);
    this.name = "ThreadError";
  }
}

function threadResponse(thread: Thread): ThreadRecord {
  return {
    id: thread.id,
    botId: thread.botId,
    title: thread.title,
    createdAt: thread.createdAt.toISOString(),
    updatedAt: thread.updatedAt.toISOString(),
    archivedAt: thread.archivedAt?.toISOString() ?? null,
    unread: threadReadPosition(thread).unread,
  };
}

function reactionsResponse(counts: ReactionCount[]) {
  return counts.map(({ emoji, count, reacted }) => ({ emoji, count, reacted }));
}

/** subagentRunId and subagents of a message, when it has them (core readMessageContent checked their shape). */
function subagentFields(content: unknown) {
  const { subagentRunId, subagents } = readMessageContent(content);
  return { ...(subagentRunId !== undefined ? { subagentRunId } : {}), ...(subagents ? { subagents } : {}) };
}

/** A tool message's activity, when it has one (core readMessageContent checked its shape). */
function activityField(content: unknown) {
  const { activity } = readMessageContent(content);
  return activity !== undefined ? { activity } : {};
}

/** The history contract exposes only the roles the messages table holds (core MESSAGE_ROLES). */
function threadHistoryRole(role: string): ThreadHistoryMessage["role"] {
  if (role === "user" || role === "assistant" || role === "system" || role === "tool" || role === "reasoning") return role;
  throw new Error(`Unsupported stored message role: ${role}`);
}

async function activeRunSource(db: Db, scope: { userId: string; threadId: string; runId: string }): Promise<RunActivitySource | undefined> {
  const [run, group, task] = await Promise.all([
    getRunForThreadUser(db, scope), currentChannelTask(db, scope), getThreadTask(db, scope),
  ]);
  if (run?.initiator === "routine" || run?.taskId || group?.rootInitiator === "routine" || task?.source === "routine") return "routine";
  if (group || task?.source === "bot" || run?.botMessage) return "handoff";
}

type History = Omit<Awaited<ReturnType<RunRequestService["history"]>>, "lastRunFailure" | "reset"> & { reset?: ThreadHistoryResponse["reset"] };
type Interrupts = Awaited<ReturnType<typeof listThreadInterrupts>>;

export function assembleThreadHistory(
  history: History,
  counts: ReactionCount[],
  open: Interrupts,
  expired: Interrupts,
  activeRun: NonNullable<ThreadHistoryResponse["activeRun"]> | null,
  query: ThreadHistoryQuery = { scope: "current" },
): ThreadHistoryResponse {
  const { rows } = history;
  let headId = history.headId;
  if (query.scope === "earlier") {
    headId = rows.at(-1)?.id ?? null;
    if (query.messageId) {
      const branch = new Set([query.messageId]);
      for (const row of rows) {
        if (row.id === query.messageId || (row.parentId !== null && branch.has(row.parentId))) {
          branch.add(row.id);
          headId = row.id;
        }
      }
    }
  }
  // A setup message (a bot's welcome prompt) is for the bot only: people never see it.
  const visible = withoutSetupMessages(rows, headId);
  // The projection opens a row before its first text delta. Skip unfilled assistant rows and
  // reconnect any children to the closest message that remains in the history.
  const emptyParents = new Map<string, string | null>();
  const messages = visible.rows.flatMap((row) => {
    const message = toAgUiMessage(row);
    if (message?.role === "assistant" && !message.content.trim() && !message.toolCalls?.length
      && !readMessageContent(row.content).attachments?.length) {
      emptyParents.set(row.id, row.parentId);
      return [];
    }
    return [{ row, message }];
  });
  const shown = new Set(messages.map(({ row }) => row.id));
  const visibleParent = (id: string | null) => {
    while (id !== null && emptyParents.has(id)) id = emptyParents.get(id) ?? null;
    return id !== null && shown.has(id) ? id : null;
  };
  const countsByMessage = new Map<string, ReactionCount[]>();
  for (const count of counts) {
    const list = countsByMessage.get(count.messageId) ?? [];
    list.push(count);
    countsByMessage.set(count.messageId, list);
  }
  const byId = new Map(messages.map(({ row, message }) => [row.id, message]));
  // A pending approval rides on the assistant message holding its call, as the client got it in
  // RUN_FINISHED (same builder), so the tool card can ask again after a reload.
  const interruptsByMessage = new Map<string, WireInterrupt[]>();
  for (const interrupt of open) {
    if (interrupt.kind === "question") continue;
    const anchor = byId.get(interrupt.anchorMessageId);
    const call = anchor?.role === "assistant" ? anchor.toolCalls?.find((entry) => entry.id === interrupt.toolCallId) : undefined;
    if (!call || interrupt.toolCallId === null) continue;
    const list = interruptsByMessage.get(interrupt.anchorMessageId) ?? [];
    list.push(
      approvalInterrupt({
        id: interrupt.id,
        kind: interrupt.kind === "remote_approval" ? "remote_approval" : "approval_required",
        subagentRunId: interrupt.subagentRunId,
        parentSubagentRunId: interrupt.parentSubagentRunId,
        parentToolCallId: interrupt.parentToolCallId,
        botId: interrupt.botId,
        threadId: interrupt.threadId,
        runId: interrupt.runId,
        toolCallId: interrupt.toolCallId,
        // As RUN_FINISHED names it: the tool inside a catalog call, but an agent's own call as the agent named it.
        toolName: (interrupt.kind === "remote_approval" ? call.function : storedCallTarget(call.function)).name,
        originalToolName: interrupt.originalToolName,
        handOffReason: interrupt.handOffReason,
        skillPreview: interrupt.skillPreview,
        expiresAt: interrupt.expiresAt,
      }),
    );
    interruptsByMessage.set(interrupt.anchorMessageId, list);
  }
  // An approval nobody answered in time is not served as open: the card shows it expired.
  const expiredByMessage = new Map<string, Array<{ id: string; toolCallId: string }>>();
  for (const interrupt of expired) {
    if (interrupt.kind === "question") continue;
    const anchor = byId.get(interrupt.anchorMessageId);
    const call = anchor?.role === "assistant" ? anchor.toolCalls?.find((entry) => entry.id === interrupt.toolCallId) : undefined;
    if (!call || interrupt.toolCallId === null) continue;
    const list = expiredByMessage.get(interrupt.anchorMessageId) ?? [];
    list.push({ id: interrupt.id, toolCallId: interrupt.toolCallId });
    expiredByMessage.set(interrupt.anchorMessageId, list);
  }
  return {
    messages: messages.map(({ row, message }) => ({
      id: row.id,
      parentId: visibleParent(row.parentId),
      runId: row.runId,
      role: threadHistoryRole(row.role),
      // A string for every role: the text, or a tool message's result.
      content: message?.content ?? messageText(row.content),
      ...(row.role === "user" ? { botMessage: readMessageContent(row.content).botMessage, voice: readMessageContent(row.content).voice } : {}),
      ...(row.role === "user" || row.role === "assistant" ? { attachments: readMessageContent(row.content).attachments } : {}),
      ...(row.role === "reasoning" ? { reasoning: readMessageContent(row.content).reasoning } : {}),
      ...(row.role === "assistant" ? { surfaces: readMessageContent(row.content).surfaces?.map(richUiSurfaceHeader), plan: readMessageContent(row.content).plan } : {}),
      ...(row.role === "assistant" && row.runId === null && row.content && typeof row.content === "object" && "teachDraft" in row.content
        ? { teachDraft: TeachDraftCardSchema.safeParse(row.content.teachDraft).data } : {}),
      ...(message?.role === "assistant" && message.toolCalls?.length ? { toolCalls: message.toolCalls } : {}),
      // A message written inside one names it; the message holding
      // the calls that started subagents lists them, so the client nests them under those calls.
      ...subagentFields(row.content),
      ...(message?.role === "tool"
        ? { toolCallId: message.toolCallId, ...(message.error !== undefined ? { error: message.error } : {}), ...activityField(row.content) }
        : {}),
      ...(interruptsByMessage.has(row.id) ? { interrupts: interruptsByMessage.get(row.id) } : {}),
      ...(expiredByMessage.has(row.id) ? { expiredInterrupts: expiredByMessage.get(row.id) } : {}),
      createdAt: row.createdAt.toISOString(),
      reactions: reactionsResponse(countsByMessage.get(row.id) ?? []),
    })),
    headId: visibleParent(visible.headId),
    activeRun,
    ...(history.reset ? { reset: history.reset } : {}),
  } satisfies ThreadHistoryResponse;
}

export type BotThreadService = ReturnType<typeof createBotThreadService>;

export function createBotThreadService(db: Db) {
  async function requireBot(userId: string, botId: string, mutable = false): Promise<void> {
    const bot = await getAccessibleBot(db, { botId, userId });
    if (!bot) throw new ThreadError("not_found");
    if (mutable && bot.archivedAt) throw new ThreadError("bot_archived");
  }
  return {
    requireBot,
    async list(userId: string, botId: string) {
      await requireBot(userId, botId);
      return { threads: (await listThreadsForBot(db, { userId, botId })).map(threadResponse) };
    },
    async create(userId: string, botId: string, body: CreateThreadBody) {
      const thread = await createThread(db, { userId, botId, title: body.title ?? null });
      return { thread: threadResponse(thread) };
    },
    async openInbox(userId: string, botId: string) {
      const thread = await ensureLocalBotInbox(db, { userId, botId });
      if (!thread || !await getAccessibleBot(db, { userId, botId: thread.botId })) throw new ThreadError("not_found");
      return { thread: threadResponse(thread) };
    },
  };
}

function chatQueueResponse(status: Awaited<ReturnType<typeof enqueueChatMessage>>) {
  switch (status) {
    case "queued": case "steering": case "steered": case "sent": case "cancelled":
      return ChatQueueResponseSchema.parse({ status });
    default:
      throw new ThreadError(status);
  }
}

export type ThreadService = ReturnType<typeof createThreadService>;

type SurfaceScope = { userId: string; threadId: string; surfaceId: string };

async function actionSurface(db: Db | DbTransaction, scope: SurfaceScope) {
  const thread = await getThreadForUser(db, scope);
  const bot = thread && await getAccessibleBot(db, { userId: scope.userId, botId: thread.botId });
  if (!thread || !bot || await isChannelExecutionThread(db, scope)) throw new ThreadError("not_found");
  const row = await getThreadSurface(db, scope);
  const surface = A2uiSurfaceSchema.safeParse(row?.surface);
  if (!row || !surface.success || surface.data.anchorMessageId !== row.anchorMessageId) throw new ThreadError("not_found");
  return { thread, bot, surface: surface.data, currentContext: row.currentContext, remoteSurfaceWireId: row.remoteSurfaceWireId };
}

/** Use the thread-scoped run primary key to reserve a click without a second ledger. */
function surfaceActionRunId({ userId, threadId }: SurfaceScope, key: string) {
  const hash = argumentsFingerprint(JSON.stringify(["ownbot.a2ui.action", userId, threadId, key.toLowerCase()]))!;
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function createThreadService({ db, runRequests, artifacts }: {
  db: Db; runRequests: RunRequestService; artifacts: Pick<ReturnType<typeof createArtifactService>, "page">;
}) {
  async function ownedThread(userId: string, threadId: string): Promise<Thread> {
    const thread = await getThreadForUser(db, { threadId, userId });
    if (!thread || !await getAccessibleBot(db, { userId, botId: thread.botId })) throw new ThreadError("not_found");
    return thread;
  }
  return {
    /** One page of the actor's chats across all their non-archived bots, newest activity first. */
    async list(userId: string, query: ThreadListQuery): Promise<ThreadPage> {
      const page = await listThreadsForUser(db, { ...query, userId, cursor: query.cursor?.toLowerCase() });
      return { threads: page.threads.map(threadResponse), nextCursor: page.nextCursor, syncedAt: page.syncedAt };
    },
    async get(userId: string, threadId: string): Promise<{ thread: ThreadRecord }> {
      return { thread: threadResponse(await ownedThread(userId, threadId)) };
    },
    async readState(userId: string, threadId: string, action: ThreadReadStateBody) {
      const position = await updateThreadReadState(db, { userId, threadId }, action);
      if (!position) throw new ThreadError("not_found");
      return position;
    },
    async surface(userId: string, threadId: string, surfaceId: string) {
      const thread = await ownedThread(userId, threadId);
      const row = await getThreadSurface(db, { userId, threadId, surfaceId });
      const surface = RichUiSurfaceSchema.safeParse(row?.surface);
      if (!surface.success || surface.data.anchorMessageId !== row?.anchorMessageId) throw new ThreadError("not_found");
      if (!("htmlPage" in surface.data)) return surface.data;
      const html = await artifacts.page(userId, surface.data.htmlPage.artifactId ?? surfaceId);
      const ids = htmlPageArtifactIds(html);
      if (!ids.length) return { ...surface.data, html };
      const media = new Map((await getArtifacts(db, userId, ids))
        .filter((file) => file.botId === thread.botId && file.sourceThreadId === threadId && isInlineArtifactMedia(file.mediaType))
        .map((file) => [file.id, file.sizeBytes]));
      let bytes = 0;
      const mediaArtifactIds = ids.filter((id) => {
        const size = media.get(id);
        if (size === undefined || bytes + size > ARTIFACT_INLINE_MAX_BYTES) return false;
        bytes += size;
        return true;
      });
      return { ...surface.data, html, mediaArtifactIds };
    },
    async requireActionSurface(scope: SurfaceScope) {
      await actionSurface(db, scope);
    },
    async submitSurfaceAction(scope: SurfaceScope, request: A2uiActionRequest) {
      const { userId, threadId, surfaceId } = scope;
      const { idempotencyKey, ...payload } = request;
      const runId = surfaceActionRunId(scope, idempotencyKey);
      const fingerprint = argumentsFingerprint(JSON.stringify({ surfaceId, ...payload }))!;
      const interactive = await db.transaction(async (tx) => {
        await lockThreadForWrite(tx, scope);
        const { thread, bot, surface, currentContext, remoteSurfaceWireId } = await actionSurface(tx, scope);
        if (surface.closed || !currentContext || surface.revision !== request.revision) throw new ThreadError("stale_surface");
        if (thread.archivedAt) throw new ThreadError("thread_archived");
        if (bot.archivedAt) throw new ThreadError("bot_archived");
        const existing = await getRunForThreadUser(tx, { ...scope, runId });
        if (existing) {
          if (existing.executionIntent?.surfaceActionFingerprint !== fingerprint) throw new ThreadError("idempotency_conflict");
          return existing.directDispatch;
        }
        const input = readA2uiSurfaceInput(surface);
        if (!input || !("components" in input)) throw new ThreadError("unknown_action");
        const action = resolveA2uiAction(input, request);
        if (action.error) throw new ThreadError(action.error);
        const text = JSON.stringify({ type: "a2ui_action", surfaceId, revision: surface.revision, componentId: request.componentId,
          action: action.name, label: action.label, context: action.context });
        const surfaceAction = bot.runtimeKind === "agui_remote" ? {
          name: action.name, surfaceId: remoteSurfaceWireId ?? surfaceId, sourceComponentId: request.componentId, context: action.context,
          timestamp: new Date().toISOString(),
        } : undefined;
        const admittedDirect = await admitRun(tx, { actorId: userId, thread, bot, runId, userMessages: [{ id: crypto.randomUUID(), text }], webChat: true, surfaceAction },
          { interactive: true, surfaceActionFingerprint: fingerprint });
        await insertAuditEvent(tx, {
          userId, botId: bot.id, threadId, runId, initiatorKind: "person", eventType: "action.observed",
          action: "a2ui.submit", intent: "write", decision: "observed", decisionSource: "user_request", carriedOut: false,
          target: { surfaceId, surfaceRevision: String(surface.revision), surfaceAction: action.name, outcome: "admitted" },
        });
        return admittedDirect;
      });
      if (interactive) wakeCommittedInteractiveRun(db, { userId, threadId, runId });
      return { runId };
    },
    async mutable(userId: string, threadId: string): Promise<void> {
      const thread = await ownedThread(userId, threadId);
      if (thread.archivedAt) throw new ThreadError("thread_archived");
    },
    async clearContext(userId: string, threadId: string) {
      const result = await clearThreadContext(db, { userId, threadId });
      if (result.status === "thread_busy") throw new ThreadBusyError(threadId);
      if (result.status !== "cleared") throw new ThreadError(result.status);
      return { resetSeq: result.resetSeq, clearedAt: result.clearedAt };
    },
    async compactContext(userId: string, threadId: string) {
      const scope = { userId, threadId };
      const result = await withIdleChatContext(db, scope, async (tx, thread) => {
        const bot = await getAccessibleBot(tx, { userId, botId: thread.botId });
        if (!bot) return { status: "not_found" } as const;
        if (bot.archivedAt) return { status: "bot_archived" } as const;
        if (bot.runtimeKind === "cli" && providerCompaction(bot.provider) === "none") return { status: "compaction_unsupported" } as const;
        const runId = crypto.randomUUID();
        const interactive = await admitRun(tx, { actorId: userId, thread, bot, runId, userMessages: [], compactContext: true }, { interactive: true });
        return { status: "queued", runId, interactive, startSeq: await runStartSeq(tx, { ...scope, runId }) } as const;
      });
      if (result.status === "thread_busy") throw new ThreadBusyError(threadId);
      if (result.status !== "queued") throw new ThreadError(result.status);
      if (result.interactive) wakeCommittedInteractiveRun(db, { ...scope, runId: result.runId });
      return { runId: result.runId, startSeq: result.startSeq };
    },
    async enqueue(userId: string, threadId: string, id: string, text: string, voice?: true, artifactIds?: string[]) {
      return chatQueueResponse(await enqueueChatMessage(db, { userId, threadId, id, text, voice, artifactIds }));
    },
    async changeQueue(userId: string, threadId: string, id: string, action: Parameters<typeof changeChatMessage>[2]) {
      return chatQueueResponse(await changeChatMessage(db, { userId, threadId, id }, action));
    },
    async history(userId: string, threadId: string, query: ThreadHistoryQuery): Promise<ThreadHistoryResponse> {
      // Capture the cursor before loading content so a concurrent reply cannot be acknowledged by an older history.
      const readState = query.scope === "current" ? await getChatReadPosition(db, { userId, threadId }) : undefined;
      const [history, counts, open, expired, mailbox, queue, routineEvents, memoryEvents, context, contextMarkers, skillLearning, taskReports, routineThread] = await Promise.all([
        runRequests.history(threadId, userId, query.scope),
        listReactionCounts(db, { threadId, userId }),
        listThreadInterrupts(db, { threadId, userId, open: true }),
        listExpiredThreadInterrupts(db, { threadId, userId }),
        listBotMailbox(db, { threadId, userId }),
        listPendingChatMessages(db, { threadId, userId }),
        listRoutineThreadEvents(db, userId, threadId),
        listMemoryChangeThreadEvents(db, userId, threadId),
        getThreadContextCompaction(db, { userId, threadId }),
        listContextCompactionMarkers(db, { userId, threadId }),
        threadSkillLearning(db, { userId, threadId }),
        listTaskReports(db, { userId, threadId }),
        query.scope === "current" && hasThreadRoutine(db, { userId, threadId }),
      ]);
      let activeRun: NonNullable<ThreadHistoryResponse["activeRun"]> | null = null;
      if (query.scope === "current" && history.runId) {
        const scope = { threadId, userId, runId: history.runId };
        const [startSeq, source] = await Promise.all([runStartSeq(db, scope), activeRunSource(db, scope)]);
        activeRun = { runId: scope.runId, startSeq, ...(source && { source }) };
      }
      const assembled = assembleThreadHistory(history, counts, open, expired, activeRun, query);
      let readTarget = readState?.readTarget;
      if (readTarget?.kind === "interrupt" && !open.some(({ id }) => id === readTarget?.id)) readTarget = undefined;
      if (readTarget?.kind === "delivery") {
        const delivered = assembled.messages.find(({ botMessage }) => botMessage?.deliveryId === readTarget?.id);
        if (delivered) readTarget = { kind: "message", id: delivered.id };
      }
      if (readState?.replyRunId) {
        const reply = assembled.messages.filter((message) => message.runId === readState.replyRunId &&
          message.role === "assistant" && !message.subagentRunId &&
          (message.content.trim() || message.attachments?.length || message.surfaces?.length)).at(-1);
        if (reply) readTarget = { kind: "message", id: reply.id };
      }
      const failure = history.lastRunFailure;
      const event = failure?.event;
      const errorFrame = event?.payload && typeof event.payload === "object" ? toWireEvent(event) : null;
      const lastRunError = failure && {
        runId: failure.runId,
        message: errorFrame && "message" in errorFrame && typeof errorFrame.message === "string"
          ? errorFrame.message : INTERNAL_RUN_ERROR_MESSAGE,
      };
      const admitted = new Set(assembled.messages.flatMap((message) => (message.botMessage ? [message.botMessage.deliveryId] : [])));
      // A teammate message links to the chat it came from, and a reply quotes its request.
      const views = await viewAdmittedBotMessages(db, { userId, threadId, deliveryIds: [...admitted] });
      const state = context && context.state?.provider === context.provider && context.state.model === context.modelId ? context.state : null;
      const compactionSupported = !!context && !context.archivedAt && !context.botArchivedAt
        && (context.runtimeKind === "agui_remote" || providerCompaction(context.provider) !== "none");
      const resetSeq = history.reset?.resetSeq ?? 0;
      const inContext = (seq: number) => query.scope === "earlier" ? seq < resetSeq : seq > resetSeq;
      const clearedAt = history.reset?.clearedAt;
      const inContextByTime = ({ createdAt }: { createdAt: string }) => query.scope === "earlier"
        ? clearedAt !== undefined && createdAt <= clearedAt
        : clearedAt === undefined || createdAt > clearedAt;
      const questions = skillLearning?.questions.filter(inContextByTime);
      const markers = contextMarkers.filter(({ seq }) => inContext(seq)).flatMap(({ seq, payload }) => {
        const marker = ContextCompactionMarkerSchema.safeParse({ ...(payload as { value: object }).value, seq });
        return marker.success ? [marker.data] : [];
      });
      const result = {
        ...assembled,
        ...(readState ? { readPosition: readState.readPosition } : {}),
        ...(readTarget ? { readTarget } : {}),
        ...(skillLearning && questions?.length ? { skillLearning: { ...skillLearning, questions } } : {}),
        ...(taskReports.length ? { taskReports: taskReports.filter(({ seq }) => inContext(seq)) } : {}),
        ...(lastRunError ? { lastRunError } : {}),
        ...(routineThread && { routineThread: true as const }),
        // A chat whose bot cannot compact and that never compacted keeps the history response it had.
        ...(compactionSupported || markers.length ? { contextCompaction: {
          supported: compactionSupported,
          awaitingApproval: open.length > 0,
          usage: state?.usage ?? null,
          warning: contextCompactionWarning(state ?? null),
          markers,
        } } : {}),
        ...(routineEvents.length ? { routineEvents: routineEvents.filter(({ seq }) => inContext(seq)).map((event) => {
          const frame = event.payload as { name: string; value: Record<string, unknown> };
          return RoutineThreadEventSchema.parse({ ...frame.value, seq: event.seq, type: frame.name, createdAt: event.createdAt.toISOString() });
        }) } : {}),
        ...(memoryEvents.length ? { memoryChanges: memoryEvents.map((event) => {
          const frame = event.payload as { value: Record<string, unknown> };
          return MemoryChangeThreadEventSchema.parse({ ...frame.value, seq: event.seq, createdAt: event.createdAt.toISOString() });
        }) } : {}),
        queue,
        messages: assembled.messages.map((message) => {
          const view = message.botMessage && views.get(message.botMessage.deliveryId);
          return view ? { ...message, botMessage: view } : message;
        }),
      };
      const entries = mailbox.filter((entry) => inContextByTime(entry)
        && (entry.direction === "outbound" || !admitted.has(entry.deliveryId)));
      return entries.length ? { ...result, mailbox: entries } : result;
    },
    async react(userId: string, threadId: string, messageId: string, emoji: string, remove: boolean) {
      const change = remove ? removeReaction : addReaction;
      const result = await change(db, { userId, threadId, messageId, emoji });
      if (result === "not_found") throw new ThreadError("not_found");
      if (result === "thread_archived") throw new ThreadError("thread_archived");
      const counts = await listReactionCounts(db, { userId, threadId, messageId });
      return { reactions: reactionsResponse(counts) };
    },
    async export(userId: string, threadId: string, format: ExportFormat) {
      const thread = await ownedThread(userId, threadId);
      const [bot, rows] = await Promise.all([
        getAccessibleBot(db, { botId: thread.botId, userId }),
        loadMessages(db, { threadId: thread.id, userId }),
      ]);
      if (!bot) throw new Error(`thread ${thread.id} has no bot of its user`);
      const turnsWithText = new Set(rows.filter((row) => row.role === "assistant" && messageText(row.content).trim())
        .map((row) => row.runId));
      const transcript = {
        exportedAt: new Date(),
        bot: { id: bot.id, name: bot.name },
        thread: {
          id: thread.id,
          title: thread.title,
          createdAt: thread.createdAt,
          archivedAt: thread.archivedAt,
        },
        // Export the stored messages in creation order.
        messages: rows.filter((row) => row.role !== "reasoning" && !isSetupMessage(row)).map((row) => ({
          id: row.id,
          role: row.role,
          text: row.role === "assistant" && !turnsWithText.has(row.runId)
            ? readMessageContent(row.content).surfaces?.map(({ summary }) => summary).join("\n") ?? messageText(row.content)
            : messageText(row.content),
          createdAt: row.createdAt,
        })),
      };
      return { body: format === "json" ? transcriptJson(transcript) : transcriptMarkdown(transcript), filename: exportFilename(transcript, format) };

    },
    async rename(userId: string, threadId: string, title: string) {
      const renamed = await renameThread(db, { threadId, userId, title });
      if (!renamed) throw new ThreadError("thread_archived");
      return { thread: threadResponse(renamed) };
    },
    async archive(userId: string, threadId: string): Promise<void> {
      const thread = await ownedThread(userId, threadId);
      if (thread.archivedAt || await archiveThread(db, { threadId: thread.id, userId })) return;
      if (!(await ownedThread(userId, threadId)).archivedAt) throw new ThreadError("thread_inbox");
    },
  };
}
