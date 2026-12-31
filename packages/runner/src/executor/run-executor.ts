import type { userComputerForRun } from "../services/user-computer-gateway.ts";
import { userComputerTurnNote, type UserComputerTurnState } from "./user-computer-turn.ts";
import { getReadyPersonalGatewayRevision, getProviderNativeToolMode, getProviderAccount, getThreadTask, isOrdinaryChatTurn, listThreadInterrupts, listTaskReports, listTaskUpdates } from "@ownbot/db";
import { VISUAL_MEDIA_LIMITS, computerTurnLane, supportsOwnBotOnly, type ProviderNativeToolMode } from "@ownbot/contracts";
import { taskContext, taskReportsContext } from "./task-context.ts";
import { taskNoticeGateway } from "./task-notice-policy.ts";
import { createTaskNoticeReply } from "./task-notice-reply.ts";
import { taskReplyIds } from "./admit-run.ts";
import { remoteA2uiToolResult } from "../agui/a2ui-middleware.ts";
import type { AttachmentStorage } from "../services/attachment-delivery.ts";
import { toolPolicyMode } from "../gateway/mode.ts";
import { createRunPersistence } from "./run-persistence.ts";
import { createReplyAttachments } from "./reply-attachments.ts";
import { createVisualMediaResolver } from "./visual-media.ts";
import { createUiShowRun } from "./ui-show.ts";
import { createRichUiPreview, richUiPreviewOutcome } from "./rich-ui-preview.ts";
import { createFrameGate } from "./frame-gate.ts";
import { createRunInput, latestRequest, remoteCheckpointIndex, runUsage, runtimeMessages, toRunMessage } from "./run-input.ts";
import { completeRemoteShortCall } from "./remote-short-call.ts";
import { newContextState } from "./context-compaction.ts";
import { createUsageRecorder } from "./usage-recorder.ts";
export { messageText } from "./run-input.ts";
export { resolveThreadForRun, ThreadBotMismatchError, ThreadArchivedError } from "./thread-for-run.ts";
export type { ResolveThreadInput } from "./thread-for-run.ts";
import { RunRefusedError, FrameRefusedError, errorInfo } from "./run-errors.ts";
export { RunRefusedError, FrameRefusedError } from "./run-errors.ts";
import { measureRun } from "../metrics/run-metrics.ts";
import { logRunTerminal } from "./run-logging.ts";
import { createToolArguments } from "./tool-arguments.ts";
import { createReasoningGate, type MemoryContext, memoryContextBlock, messagingMemoryContextBlock, ReasoningSequenceError } from "@ownbot/contracts";
import { EventType, type BaseEvent } from "@ag-ui/core";
import type { ActionGateway } from "@ownbot/adapter-kit";
import { providerMcpToolSchema } from "@ownbot/adapters";
import {
  type InitiatorKind,
  type BotMessageOrigin,
  type A2uiUserAction,
  type InternalMessageRole,
  type RunErrorCode,
  type RunStatus,
  type RunLease,
  type ThinkingLevel,
  type RoutineHookPayload,
  type ToolCallErrorCode,
  shortThreadTitle,
  CONTEXT_COMPACTED_EVENT,
  CONTEXT_USAGE_EVENT,
  IDLE_TIMEOUT_RUN_ERROR_MESSAGE,
  PROVIDER_RUN_ERROR_MESSAGES,
  MESSAGE_ATTACHMENTS_EVENT,
  HTML_RENDER_TOOL,
  HTML_RENDER_ARGUMENT_MAX_BYTES,
  UI_SHOW_TOOL,
  A2uiSurfaceSchema,
  readA2uiSurfaceInput,
  redactCliOutput,
  REMOTE_AGENT_TOOL,
  isRichUiTool,
  safeRichUiArguments,
  storedCallTarget,
  type ContextCompactionState,
  type ProviderId,
  type RichUiPreview,
} from "@ownbot/contracts";
import {
  type Frame,
  classifyFrame,
  readMessageContent,
  toMessageContent,
  createRunMessageProjection,
} from "@ownbot/core";
import {
  type Bot,
  type PendingApproval,
  type Db,
  type RemoteResumed,
  type RoutineContext,
  type ResumedCall,
  type RunBatch,
  type RemoteSurfaceBinding,
  remoteSurfaceAliasKey,
  InvalidSkillSnapshotError,
  RunLeaseLostError,
  RunStopRequestedError,
  type Thread,
  ThreadBusyError,
  appendMessages,
  appendRunBatch,
  beginRun,
  getAccessibleBot,
  wasBotRestrictionLifted,
  loadMessages,
  getRemoteThreadSurface,
  listHistoryWorkSteps,
  listReplyAttachments,
  getMessagingRunSource,
  listMessagingMemories,
  loadPolicy,
  loadEnabledSkills,
  loadTurnMemoryContext,
  memoryReviewEnabledForTurn,
  setFirstMessageTitle,
  markRunExecutionStarted,
  yieldUnstartedRunLease,
  withRunLease,
  isChannelExecutionThread,
  admitSteeredDelivery,
  getBotDeliveryForThread,
  getChatSteer,
  listSteerableDeliveries,
  listChatSteers,
  releaseChatSteers,
} from "@ownbot/db";
import { MEMORY_REVIEW_GUIDANCE } from "./agent-runtime.ts";
import { loggedFrame, loggedMessageLinked, loggedRunStarted } from "../agui/event-log.ts";
import { approvalInterrupt } from "../agui/interrupts.ts";
import { runErrorFrame, toolResultFrame } from "../agui/mapper.ts";
import type { ParsedResume, ParsedUserMessage } from "../agui/run-input.ts";
import { type FrameGateLimits, type RemoteAgentSettings, env, remoteDataAt } from "../env.ts";
import { createActionGateway, createDbAuditStore, createDbPolicySource, createRunLeaseGuard } from "../gateway/gateway.ts";
import { createRunReviewer } from "../gateway/reviewer.ts";
import { argumentsFingerprint } from "../tools/fingerprint.ts";
import { type ScheduleFlush, startCommandActivity } from "../tools/activity.ts";
import {
  type ApprovalPending,
  type GovernedToolSet,
  type ToolOutcome,
  type ToolRegistry,
  type ConnectorTools,
  type QuestionPending,
  cliQuestionToolResult,
  cliToolResult,
  cliToolFailure,
  isApprovalPending,
  isQuestionPending,
  governedTools,
  runTools,
} from "../tools/governed.ts";
import { isNativeA2uiActivity } from "../agui/native-a2ui.ts";
import { createRoutineReplyFilter } from "./routine-reply.ts";
import { type EventPipelineConfig, RunEventPipeline, sanitizeStreamed } from "./event-pipeline.ts";
import { logEvent } from "../logging/logger.ts";
import { logInternalError } from "./internal-error.ts";
import { type PlayedRun, RunRegistry, type StopReason } from "./run-registry.ts";
import {
  type AgentRuntime,
  type FrameSink,
  type RunMessage,
} from "./agent-runtime.ts";
import { type RuntimeBot, type RuntimeFactory, type RuntimeRegistry, runtimeFor } from "./runtime-registry.ts";
import type { ThreadTitleJob } from "./thread-title.ts";
import { type UsageWriter } from "./usage-recorder.ts";
import { cliPermissions, createRunApproval, createRunQuestion } from "./cli-permissions.ts";
import { STEERED_MESSAGE_EVENT } from "./cli-runtime.ts";
import type { SandboxLifecycle } from "../sandbox/lifecycle.ts";
import { OwnerSubscriptionProviderSchema } from "@ownbot/contracts";
import { modelGatewayDeployment, modelGatewayEnabled, type ModelGatewaySelection } from "./model-gateway.ts";
import { resolveProviderSelection } from "./provider-access.ts";

/** A string field of a frame (its producer, the mapper or a remote runtime's ingress, checked it). */
function fieldOf(frame: BaseEvent, name: string): string {
  return (frame as unknown as Record<string, string>)[name]!;
}

/** The outcome of a RUN_FINISHED frame; a frame without one succeeded. */
function outcomeOf(frame: BaseEvent): string {
  return (frame as { outcome?: { type: string } }).outcome?.type ?? "success";
}

async function selectCliAccess(deps: RunExecutorDeps, scope: { userId: string; botId: string }, provider: ProviderId | null | undefined, restricted: boolean, workspacePrivate: boolean, personal?: ExecuteRunInput["personalProvider"]) {
  if (personal?.mode === "personal_gateway") {
    const deployment = modelGatewayDeployment();
    const revision = deployment === personal.deployment && provider
      ? await getReadyPersonalGatewayRevision(deps.db, { userId: scope.userId, provider }, deployment) : undefined;
    const modelGateway: ModelGatewaySelection | undefined = deps.lease && deps.cliSandbox && revision === personal.revision ? personal : undefined;
    return { ownerCli: Boolean(modelGateway && !restricted && await deps.cliOwner?.(scope.userId)), ownSignIn: undefined, modelGateway, model: undefined };
  }
  const { access, model } = provider ? await resolveProviderSelection(deps, scope.userId, provider, {
    botId: scope.botId, restricted, workspacePrivate, allowShared: Boolean(deps.cliRuntime),
  }) : { access: "unavailable" as const, model: undefined };
  const ownerCli = access === "host";
  const account = provider && access === "own_sign_in" ? await getProviderAccount(deps.db, { userId: scope.userId, provider }) : undefined;
  const ownSignIn = account?.state === "ready" ? account.revision : undefined;
  // Where the gateway manages the owner's subscription, it must be the only token refresher.
  const gatewayProvider = OwnerSubscriptionProviderSchema.safeParse(provider);
  const modelGateway = access === "shared" || access === "owner_api_key" || access === "owner_subscription" ? access
    : ownerCli && gatewayProvider.success && modelGatewayEnabled() ? "auto" as const : undefined;
  return { ownerCli, ownSignIn, modelGateway, model };
}

export interface RunExecutorDeps {
  db: Db;
  /** Set by the worker claim; every event/message/terminal transaction must match this fence. */
  lease?: RunLease;
  /** In-process runtime fixture for characterization tests. */
  runtime?: AgentRuntime;
  /** The runtime of agui_remote bots; absent: their runs fail before anything is dialled. */
  remoteRuntime?: RuntimeFactory;
  remoteAgents?: RemoteAgentSettings;
  cliRuntime?: RuntimeFactory;
  /** Where CLI bots run their provider (SANDBOX_PROVIDER docker); absent, a CLI run cannot start one. */
  cliSandbox?: SandboxLifecycle;
  attachmentStorage?: AttachmentStorage;
  userComputer?: { id: string; gateway: ReturnType<typeof userComputerForRun> } & UserComputerTurnState;
  cliOwner?: (actorId: string) => Promise<boolean>;
  /** What one run may write, whatever its runtime sends. Default: env (RUN_MAX_*). */
  frameGate?: FrameGateLimits;
  /** Writes a usage ledger row. Default: insertUsageRecord on `db`. */
  writeUsage?: UsageWriter;
  /** How the run's frames are batched into the event log. Default: env (EVENT_*). */
  eventPipeline?: EventPipelineConfig;
  publishPreview?: (scope: { userId: string; threadId: string; runId: string }, content: RichUiPreview) => void;
  /** Decides and audits the run's tool calls. Default: policy_rules and audit_events on `db`. */
  gateway?: ActionGateway;
  /** The tools offered to the model. Default: the server's registry (tests pass their own). */
  toolRegistry?: ToolRegistry;
  semanticMemoryEnabled?: boolean;
  /** A CLI bot's connector tools (MCP servers, Composio, …), listed for each run. Absent: none. */
  connectorTools?: ConnectorTools;
  restrictedConnectorTools?: ConnectorTools;
  /**
   * Started, not awaited, when a run completes: may replace the thread's first-message title with a
   * generated one (createThreadTitler). Never rejects. Absent: no generated titles.
   */
  titleThread?: (job: ThreadTitleJob) => Promise<void>;
  /** Where runs play. executeRun plays on a registry of its own when absent; startRun needs one. */
  runs?: RunRegistry;
  /** When command output waiting to be shown is sent (ACTIVITY_DELTA). Default: a timer; tests decide. */
  scheduleActivityFlush?: ScheduleFlush;
}

export interface ExecuteRunInput {
  actorId: string;
  /** Assigned by the server; never parsed from the client. */
  initiator?: InitiatorKind;
  botMessage?: BotMessageOrigin;
  queuedRoutine?: boolean;
  thinkingLevel?: ThinkingLevel;
  untrustedPayload?: RoutineHookPayload;
  compactContext?: true;
  /** Set from the run's routine task: the run belongs to a routine, also when a person answered it. */
  continuesRoutine?: boolean;
  /** This turn was dispatched by a host task. */
  backgroundWork?: true;
  /** Durable chat admission already linked the user turn and logged RUN_STARTED. */
  admitted?: boolean;
  /** Trusted provenance from web chat admission. */
  webChat?: boolean | undefined;
  taskReports?: import("@ownbot/contracts").ExecutionIntent["taskReports"];
  /** The server resolved this turn's uploads from the person's own artifact IDs. */
  chatUploads?: true;
  vaultResult?: import("@ownbot/contracts").ExecutionIntent["vaultResult"];
  /** Validated against a committed, actor-scoped surface at admission. */
  surfaceAction?: A2uiUserAction | undefined;
  /** Credential revision selected when a private CLI run was admitted. */
  personalProvider?: import("@ownbot/contracts").ExecutionIntent["bot"]["personalProvider"];
  /** The thread's bot: its runtime, and for a CLI bot the system prompt and the model of this run. */
  // The reasoning settings are required: a caller that forgot them must not get display on by default.
  bot: RuntimeBot & Pick<Bot, "instructions" | "modelId" | "thinkingLevel" | "reasoningDisplay"> & Partial<Pick<Bot, "name" | "richUi">>;
  thread: Thread;
  runId: string;
  userMessages: ParsedUserMessage[];
  /** The answers to the thread's pending interrupts; absent or null for a new message. */
  resume?: ParsedResume[] | null;
}

/**
 * A run of a routine task (a fire, or the follow-up that answers its interrupts) plays with the
 * routine's model, thinking level and webhook payload, read from the task in the database.
 */
function withRoutineContext(input: ExecuteRunInput, routine: RoutineContext | null): ExecuteRunInput {
  if (!routine) return input;
  return {
    ...input,
    bot: { ...input.bot, modelId: routine.modelId ?? input.bot.modelId },
    ...(routine.thinkingLevel ? { thinkingLevel: routine.thinkingLevel } : {}),
    ...(routine.untrustedPayload ? { untrustedPayload: routine.untrustedPayload } : {}),
    continuesRoutine: true,
  };
}

/**
 * Creates the run (running), settling the interrupts it answers, and starts playing it on
 * `deps.runs`, apart from any request: attach to read it. Throws before anything is written (but the
 * lazy expiry of the thread's interrupts), so a caller can refuse the request before its stream
 * opens: ThreadBusyError when the thread already has a running run, RunRefusedError when its
 * answers are refused or missing.
 */
export async function startRun(deps: RunExecutorDeps & { runs: RunRegistry }, input: ExecuteRunInput): Promise<void> {
  const begun = await beginRun(deps.db, {
    userId: input.actorId,
    threadId: input.thread.id,
    runId: input.runId,
    initiator: input.initiator,
    botMessage: input.botMessage,
    queuedRoutine: input.queuedRoutine,
    taskReplyIds: taskReplyIds(input),
    resume: input.resume ?? null,
    fingerprint: argumentsFingerprint,
    ...(input.chatUploads ? { chatAttachments: { botId: input.bot.id,
      files: input.userMessages.flatMap(({ attachments }) => attachments ?? []) } } : {}),
  });
  if (!begun.ok) {
    if (begun.reason === "thread_busy") throw new ThreadBusyError(input.thread.id);
    logEvent({ event: "run.refused", threadId: input.thread.id, runId: input.runId, reason: begun.reason });
    throw new RunRefusedError(begun.reason);
  }
  deps.runs.start({
    threadId: input.thread.id,
    runId: input.runId,
    userId: input.actorId,
    play: (signal) => playRun(deps, withRoutineContext({
      ...input, initiator: begun.run.initiator, botMessage: begun.run.botMessage ?? undefined,
    }, begun.routine), begun.resumed, begun.remote, signal),
  });
}

/**
 * A runtime without a CLI session gets turn context in its latest user message.
 */
function withLatestUserContext(messages: RunMessage[], block: string | null): RunMessage[] {
  const last = messages.map((message) => message.role).lastIndexOf("user");
  if (!block || last < 0) return messages;
  return messages.map((message, index) => index === last ? { ...message, text: `${block}\n\n${message.text}` } : message);
}

/** The worker has already admitted the request and claimed its durable lease. */
export function startClaimedRun(deps: RunExecutorDeps & { runs: RunRegistry; lease: RunLease }, input: ExecuteRunInput, resumed: readonly ResumedCall[] = [], remoteAnswers: readonly RemoteResumed[] = []): Promise<void> {
  if (deps.lease.userId !== input.actorId || deps.lease.threadId !== input.thread.id || deps.lease.runId !== input.runId) throw new RunLeaseLostError();
  return deps.runs.start({ threadId: input.thread.id, runId: input.runId, userId: input.actorId, play: (signal) => playRun(deps, input, resumed, remoteAnswers, signal) });
}

/**
 * startRun and the run's frames as one stream: ThreadBusyError is thrown by the first read. The
 * stream ends once the run is over, also when the reader leaves early (the run is not stopped).
 */
export async function* executeRun(
  deps: RunExecutorDeps,
  input: ExecuteRunInput,
): AsyncIterable<BaseEvent> {
  const runs = deps.runs ?? new RunRegistry({ db: deps.db });
  await startRun({ ...deps, runs }, input);
  const attachment = runs.attach(input.thread.id, input.actorId);
  if (!attachment) throw new Error(`run ${input.runId} is not playing`);
  try {
    yield* attachment.frames;
  } finally {
    await attachment.done;
  }
}

/** The result a refused or dropped approval gets: the tool card closes, the model sees why. */
function answerOutcome(call: ResumedCall, reason: string | undefined): ToolOutcome {
  if (call.answer === "cancelled") return { content: "The user cancelled this action.", error: "cancelled" };
  // A hand-off: the person was asked to do it themselves; nothing ran either way.
  if (call.handOff && call.answer === "approved") return { content: "The user did this themselves; it is done. Do not do it again." };
  if (call.handOff) return { content: `The user chose not to do this.${reason ? ` Reason: ${reason}` : ""}`, error: "rejected" };
  return { content: `The user rejected this action.${reason ? ` Reason: ${reason}` : ""}`, error: "rejected" };
}

/**
 * Plays a run startRun created; `resumed` are the calls it answers, in the order answered, and
 * `remoteAnswers` the answers it forwards to the bot's external agent.
 * `signal` stops the run (RunRegistry.stop). The pipeline is returned at once, before anything of
 * the run is written, so listeners attach from the run's first frame.
 */
function playRun(
  deps: RunExecutorDeps,
  input: ExecuteRunInput,
  resumed: readonly ResumedCall[],
  remoteAnswers: readonly RemoteResumed[],
  signal: AbortSignal,
): PlayedRun {
  const { db } = deps;
  const { thread, runId, actorId } = input;
  let steerHandler: (() => void) | undefined;
  const scope = { threadId: thread.id, userId: actorId };
  const taskNotice = input.taskReports?.notice === true;
  const remote = input.bot.runtimeKind === "agui_remote";
  const fixtureRuntime = input.bot.provider ? undefined : deps.runtime;
  const runtimes: RuntimeRegistry = {
    agui_remote: deps.remoteRuntime,
    cli: fixtureRuntime ? () => fixtureRuntime : deps.cliRuntime ?? (() => ({
      run: async (_input, push) => push(runErrorFrame("provider", PROVIDER_RUN_ERROR_MESSAGES.unsupported)),
    })),
  };
  const limits = deps.frameGate ?? env.frameGate;

  // Stops the runtime when the run's log can no longer be written, or another writer settled it.
  const stop = new AbortController();
  const toolSignal = AbortSignal.any([signal, stop.signal]);
  // Set once the run's terminal went through the compare-and-set (won or lost), or the run was
  // stopped: nothing else of the run is written after it but another terminal (it loses, logged).
  let settled = false;
  let shouldTitle = false;
  // The saved-memory snapshot this turn carried, persisted by the winning terminal transaction.
  let memoryCarried: MemoryContext | undefined;
  let remoteMemoryReview = false;
  let contextCheckpoint: { state: ContextCompactionState | null; event?: BaseEvent } | undefined;
  // Set when the run was stopped (fence lost, or a failed write): nothing else is written at all.
  let stopped = false;
  const startTime = Date.now();
  const timings = measureRun(deps.lease);
  // Original error metadata from runtime.run — used only for logging, never leaks content.
  // `stack` is only for run.internal_error.
  let failureInfo: { errorName: string; stack?: string } | null = null;
  // Messages and tool calls the runtime opened and did not close yet: the run's terminal closes
  // them (verifyEvents refuses RUN_FINISHED otherwise), in start order, tool calls first.
  // Built-in frames carry metadata its mapper derived; a remote's crossed the ingress gate, which
  // dropped the agent's own metadata and set only its byte-cap and terminal-repair flags.
  const reasoningTrust = remote ? "flags" : "trusted";
  const reasoning = createReasoningGate(undefined, { metadata: reasoningTrust });
  const storedReasoning = createReasoningGate(undefined, { metadata: reasoningTrust });
  const openMessages = new Set<string>();
  const openToolCalls = new Set<string>();
  /** Follows what the frame opens or closes. */
  const trackOpen = (frame: BaseEvent): void => {
    if (frame.type === EventType.TEXT_MESSAGE_START) openMessages.add(fieldOf(frame, "messageId"));
    else if (frame.type === EventType.TEXT_MESSAGE_END) openMessages.delete(fieldOf(frame, "messageId"));
    else if (frame.type === EventType.TOOL_CALL_START) openToolCalls.add(fieldOf(frame, "toolCallId"));
    else if (frame.type === EventType.TOOL_CALL_END) openToolCalls.delete(fieldOf(frame, "toolCallId"));
  };
  /** The END frames of what is open, only of the ids in `only` when given; nothing is open after. */
  const closeOpen = (only?: { toolCalls: ReadonlySet<string>; messages: ReadonlySet<string> }): BaseEvent[] => {
    const frames = [
      ...(storedReasoning({ type: "RUN_ERROR" }).slice(0, -1) as BaseEvent[]),
      ...[...openToolCalls]
        .filter((toolCallId) => !only || only.toolCalls.has(toolCallId))
        .map((toolCallId) => ({ type: EventType.TOOL_CALL_END, toolCallId }) as BaseEvent),
      ...[...openMessages]
        .filter((messageId) => !only || only.messages.has(messageId))
        .map((messageId) => ({ type: EventType.TEXT_MESSAGE_END, messageId }) as BaseEvent),
    ];
    openToolCalls.clear();
    openMessages.clear();
    return frames;
  };
  let remoteSurfaceEpoch = input.bot.remoteSurfaceEpoch ?? 0;
  const remoteSurfaceKey = (remoteSurfaceId: string) => {
    const endpointUrl = input.bot.runtimeEndpointUrl;
    if (!endpointUrl) throw new Error("Remote surface requires an endpoint.");
    const epoch = remoteSurfaceEpoch;
    return {
      botId: input.bot.id, endpointUrl, epoch,
      key: remoteSurfaceAliasKey(epoch, endpointUrl, remoteSurfaceId),
    };
  };
  const gate = createFrameGate({
    thread, bot: input.bot, runId, remote, limits, resumed, remoteAnswers,
    now: Date.now, uuid: () => crypto.randomUUID(), approvalTtlHours: env.approvalTtlHours,
    isRemoteHostTool: (name) => offered.has(name),
    async getRemoteSurface(remoteSurfaceId) {
      const row = await getRemoteThreadSurface(db, { userId: actorId, threadId: thread.id }, remoteSurfaceKey(remoteSurfaceId));
      if (!row) return;
      const parsed = A2uiSurfaceSchema.safeParse(row.surface);
      if (!parsed.success || parsed.data.closed || parsed.data.anchorMessageId !== row.anchorMessageId) return "closed";
      const previous = readA2uiSurfaceInput(parsed.data);
      if (!previous) return "closed";
      return { receipt: { surfaceId: parsed.data.surfaceId, revision: parsed.data.revision }, input: previous };
    },
  });
  const nativeToolCalls = new Map<string, RemoteSurfaceBinding | null>();
  const { admit, runMessages, reasoningMessageIds, snapshotToolCalls, activities, toolCalls } = gate;
  const openStored = new Set<string>();
  const storedToolCalls = new Set<string>();
  let runStartedFrames = 0;
  const approvals = new Map<string, ApprovalPending>();

  const { toolArgs, storedArguments, argsStored, argsFit, releaseToolCalls, privateArgs, forgetPrivateArgs } = createToolArguments();
  let preview: ReturnType<typeof createRichUiPreview> | undefined;
  const attachmentStorage = deps.attachmentStorage;

  const logged = (frames: readonly BaseEvent[]) => frames.map((frame) => loggedFrame(runId, frame));
  const projectMessages = createRunMessageProjection();
  const batchOf = (pending: readonly Frame[]): RunBatch => ({
    ...(deps.lease ? { lease: deps.lease } : {}),
    pending: logged(pending as BaseEvent[]),
    ...projectMessages(pipeline.committedThrough),
  });
  const logFenced = (current: RunStatus | null): void => {
    logEvent({ event: "run.fenced", threadId: thread.id, runId, current });
  };
  /** Another writer settled the run: stop it, write nothing more. */
  const fence = (): void => {
    settled = true;
    stopped = true;
    releaseToolCalls();
    stop.abort();
    pipeline.close();
  };

  // Runtime events are handled one at a time, in order; push resolves once its event is handled.
  let processing: Promise<void> = Promise.resolve();
  const enqueue = (task: () => Promise<void>): Promise<void> => {
    processing = processing.then(task);
    return processing;
  };

  const pipeline = new RunEventPipeline({
    config: deps.eventPipeline ?? env.eventPipeline,
    ...(deps.publishPreview ? { onPreview: (frame) => deps.publishPreview!({ ...scope, runId }, frame) } : {}),
    writeBatch: async (frames) => {
      const result = await appendRunBatch(db, { ...scope, runId, ...batchOf(frames) });
      if (result.ok) return { lastSeq: result.events.at(-1)?.seq ?? 0 };
      logFenced(result.current);
      return "fenced";
    },
    onHalt: (halt) => {
      if (halt.reason === "fenced") fence();
      else void enqueue(() => failInternally(halt.error));
    },
  });
  const waitForPerson = () => pipeline.waitForPerson();

  // Parent of the next message this run inserts: the thread head when the run starts, then the
  // run's last inserted message. Each insert also moves the thread head, whatever the run outcome.
  const cursor = { value: thread.headMessageId };

  // The tools offered to the model and the gateway deciding each call; set before the runtime runs.
  let offered: ReadonlySet<string> = new Set();
  let tools!: GovernedToolSet;
  let newUserMessages = 0;
  // A run that continues a routine task (also a person's answer to its approval) is governed as the
  // routine: only the approved call itself runs on the approval; every other call meets the
  // routine's rules (initiators: [routine]).
  const initiator: InitiatorKind = input.continuesRoutine === true ? "routine" : input.initiator ?? "person";
  const actionScope = { userId: actorId, botId: thread.botId, threadId: thread.id, runId, initiator };
  const policyMode = toolPolicyMode();
  // A running CLI exclusively holds the bot's computer. Without an independent reviewer, fail closed.
  const reviewer = createRunReviewer({
    complete: remote ? undefined : fixtureRuntime?.complete?.bind(fixtureRuntime),
    request: () => latestRequest(db, { userId: actorId, threadId: thread.id }),
    threadId: thread.id,
    runId,
    ...(input.bot.modelId ? { modelId: input.bot.modelId } : {}),
    recordLlmCall: createUsageRecorder(runUsage(deps, actionScope, { userId: actorId, botId: thread.botId, threadId: thread.id, runId })),
  });
  const baseGateway = deps.gateway ?? createActionGateway({
    mode: policyMode, audit: createDbAuditStore(db, deps.lease), policies: createDbPolicySource(db), reviewer,
    askForEffectsByDefault: (tool) => remote && tool !== REMOTE_AGENT_TOOL,
  });
  const verifyLease = deps.lease ? createRunLeaseGuard(db, deps.lease) : undefined;
  const leaseFailure = (error: unknown): void => {
    if (error instanceof RunLeaseLostError) fence();
    else if (error instanceof RunStopRequestedError) {
      stop.abort();
      void push({ type: EventType.RUN_ERROR, code: "cancelled", message: "The run was cancelled." } as BaseEvent).catch(() => {});
    }
  };
  const fencedGateway: ActionGateway = verifyLease ? {
    async check(scope, action) {
      try {
        await verifyLease(scope);
        const allowed = await baseGateway.check(scope, action);
        if (allowed === true) await verifyLease(scope);
        return allowed;
      } catch (error) { leaseFailure(error); throw error; }
    },
    async govern(scope, action) {
      try {
        await verifyLease(scope);
        return await baseGateway.govern(scope, { ...action, execute: async (args, permit) => { await verifyLease(scope); return action.execute(args, permit); } });
      } catch (error) { leaseFailure(error); throw error; }
    },
    async refuseUnknownTool(scope, call) {
      try { await verifyLease(scope); return await baseGateway.refuseUnknownTool(scope, call); }
      catch (error) { leaseFailure(error); throw error; }
    },
    redeem: (permit) => baseGateway.redeem(permit),
  } : baseGateway;
  const gateway = taskNotice ? taskNoticeGateway(fencedGateway) : fencedGateway;
  const mediaComputer = !remote && attachmentStorage?.sandbox;
  const resolveMedia = mediaComputer && attachmentStorage?.store && deps.lease ? createVisualMediaResolver({
    db, store: attachmentStorage.store, maxBytes: attachmentStorage.maxBytes, memberMaxBytes: attachmentStorage.memberMaxBytes,
    scope: actionScope, gateway, signal: toolSignal, lease: deps.lease,
    fetch: (media, permit, signal, save) => mediaComputer.run({
      ...actionScope, signal, ttlMs: VISUAL_MEDIA_LIMITS.timeoutMs, reuseAgent: true, runLease: deps.lease,
    }, permit, async ({ provider, computer, context }) => {
      if (!provider.fetchVisualMedia) throw new Error("Media downloads are unavailable on this computer.");
      return save(await provider.fetchVisualMedia(computer, media, permit, context));
    }),
  }) : undefined;
  const ui = createUiShowRun({
    ...(resolveMedia ? { resolveMedia } : {}),
    db, userId: actorId, threadId: thread.id, botName: input.bot.name ?? "Assistant",
    ...(attachmentStorage?.store ? { pages: {
      store: attachmentStorage.store, maxBytes: attachmentStorage.maxBytes, botId: thread.botId, threadId: thread.id, runId,
      signal: toolSignal,
    } } : {}),
  });

  /**
   * Answers the calls the run resumes, each with a TOOL_CALL_RESULT of this run:
   * an approved call runs (through the gateway, with its approval), a rejected or cancelled one gets
   * a fixed result. True when the model is called next: something was approved, or the request
   * brought a new message. A rejection alone ends the run without a model call.
   */
  const answer = async (previousToolAnchors: ReadonlyMap<string, string>): Promise<boolean> => {
    const reasons = new Map(input.resume?.map((entry) => [entry.interruptId.toLowerCase(), entry.entry.payload?.reason]));
    for (const call of resumed) {
      const outcome =
        call.answer === "approved" && !call.handOff
          ? await tools.runApproved({
              toolCallId: call.toolCallId,
              tool: call.tool,
              arguments: call.arguments,
              argsFingerprint: call.argsFingerprint,
              effectId: call.effectId,
              approvedAuditId: call.approvedAuditId!,
              approvedTarget: call.approvedTarget!,
              ...(remote ? { answerQuestion: (pending: QuestionPending) => answerRemoteQuestion(pending, previousToolAnchors.get(call.toolCallId)) } : {}),
            })
          : answerOutcome(call, reasons.get(call.interruptId));
      const frame = toolResultFrame({ messageId: crypto.randomUUID(), toolCallId: call.toolCallId, ...outcome });
      if (remote) await enqueue(() => handleNormalized(frame, undefined, true));
      else await push(frame);
    }
    return remote || resumed.length === 0 || resumed.some((call) => call.answer === "approved") || newUserMessages > 0;
  };

  const { insertMessages, openMessage, commitFrames, settle } = createRunPersistence({
    db, scope, runId, botId: thread.botId, pipeline, cursor, logged, batchOf, logFenced, fence,
    releaseToolCalls, stop,
    semanticMemoryEnabled: deps.semanticMemoryEnabled,
    memoryCarried: () => memoryCarried,
    remoteMemoryReview: () => remoteMemoryReview,
    contextCheckpoint: () => contextCheckpoint,
    onInserted: (messages) => {
      for (const message of messages) {
        runMessages.set(message.id, message.role);
        if (message.role === "reasoning") reasoningMessageIds.delete(message.id);
      }
    },
    onCommitted: (frames) => {
      for (const frame of frames) {
        if (frame.type.startsWith("REASONING_") && frame.type !== EventType.REASONING_ENCRYPTED_VALUE) storedReasoning(frame);
      }
    },
    onSettled: () => { settled = true; },
    onWonSettlement: () => { openStored.clear(); },
  });

  const replyAttachments = createReplyAttachments(!taskNotice && deps.lease && deps.attachmentStorage?.store && deps.attachmentStorage.sandbox
    ? {
      list: () => listReplyAttachments(db, { ...scope, runId }),
      openReply: (id, frames) => openMessage(id, "assistant", { text: "" }, frames),
    }
    : undefined);

  /** Opens the assistant message of a text delta; the message is then open until its END is stored. */
  const openText = async (id: string, role: InternalMessageRole, frames: BaseEvent[]): Promise<void> => {
    if (await openMessage(id, role, { text: "" }, frames)) {
      openStored.add(id);
      if (role === "assistant") replyAttachments.recordMessage(id, frames[0]!);
    }
  };

  const logFailed = (): void => {
    logRunTerminal({
      event: "run.failed",
      threadId: thread.id,
      runId,
      phase: "runtime",
      errorName: failureInfo?.errorName ?? "UnknownError",
      durationMs: Date.now() - startTime,
    });
  };

  /** A remote run failed (the remote, the gate, or the policy): no internal error to log. */
  const logRemoteFailed = (errorName: string): void =>
    logRunTerminal({
      event: "run.failed",
      threadId: thread.id,
      runId,
      phase: "remote",
      errorName,
      durationMs: Date.now() - startTime,
    });

  const logInternal = (message: string): void =>
    logInternalError({
      threadId: thread.id,
      runId,
      errorName: failureInfo?.errorName ?? "UnknownError",
      message,
      stack: failureInfo?.stack,
    });

  /**
   * A write of the run failed: stop the runtime, then end the run with
   * RUN_ERROR internal, first with the pending batch, then without it (a batch the database
   * refuses must not keep the run from ending). When neither can be written (database down) the
   * stream ends without a terminal; the run stays running until the startup sweep.
   */
  const failInternally = async (error: unknown): Promise<void> => {
    preview?.close();
    if (stopped) return;
    stopped = true;
    releaseToolCalls();
    stop.abort();
    failureInfo ??= errorInfo(error);
    const message = error instanceof Error ? error.message : String(error);
    // Only messages and tool calls whose START is stored are closed: one whose write failed was
    // never logged.
    const frames = [
      ...closeOpen({ toolCalls: storedToolCalls, messages: openStored }),
      runErrorFrame("internal", message),
    ];
    const reply = await replyAttachments.finish(frames).catch(() => frames);
    let lastError: unknown = error;
    for (const dropPending of [false, true]) {
      try {
        await settle(
          "failed",
          reply,
          () => {
            logFailed();
            logInternal(message);
          },
          { dropPending },
        );
        return;
      } catch (writeError) {
        lastError = writeError;
      }
    }
    settled = true;
    releaseToolCalls();
    pipeline.close();
    logInternal(message);
    logEvent({ event: "run.terminal_write_failed", threadId: thread.id, runId, errorName: errorInfo(lastError).errorName });
  };

  /**
   * The run's pending approvals as interrupts, in the order their calls
   * started; each expires APPROVAL_TTL_HOURS from now.
   */
  const pendingApprovals = (): PendingApproval[] => {
    const expiresAt = new Date(Date.now() + env.approvalTtlHours * 3_600_000);
    return [...toolCalls].flatMap(([toolCallId, call]) => {
      const approval = approvals.get(toolCallId);
      if (!approval) return [];
      return [
        {
          interruptId: crypto.randomUUID(),
          toolCallId,
          anchorMessageId: call.parentMessageId,
          expiresAt,
          tool: approval.tool,
          ...(approval.originalToolName ? { originalToolName: approval.originalToolName } : {}),
          intent: approval.intent,
          argsFingerprint: approval.argsFingerprint,
          decidedAuditId: approval.auditId,
          ...(approval.handOffReason ? { handOffReason: approval.handOffReason } : {}),
          ...(approval.skillPreview ? { skillPreview: approval.skillPreview } : {}),
        },
      ];
    });
  };

  /**
   * The frame gate refused a frame: stop the runtime and end the run with RUN_ERROR "remote" for a
   * remote runtime (the remote sent it), "internal" for a local one (a bug). The pending frames are
   * kept: they passed the gate.
   */
  const refuseFrame = async (error: FrameRefusedError, type: string): Promise<void> => {
    if (stopped) return;
    stopped = true;
    releaseToolCalls();
    stop.abort();
    logEvent({ event: "run.frame_refused", threadId: thread.id, runId, reason: error.reason, type });
    const frames = [
      ...closeOpen({ toolCalls: storedToolCalls, messages: openStored }),
      runErrorFrame(remote ? "remote" : "internal", error.message),
    ];
    try {
      await settle("failed", await replyAttachments.finish(frames), () => {
        failureInfo ??= errorInfo(error);
        if (remote) logRemoteFailed("FrameRefused");
        else {
          logFailed();
          logInternal(error.message);
        }
      });
    } catch (writeError) {
      stopped = false;
      await failInternally(writeError);
    }
  };

  /**
   * Records the message a CLI took into its turn, using the stored text and origin.
   */
  const admitChatSteer = async (id: string) => {
    if (stopped || settled || pipeline.halted || toolSignal.aborted) return false;
    const steer = await getChatSteer(db, { ...scope, runId, id });
    if (!steer) return false;
    const stored = {
      type: EventType.CUSTOM, name: STEERED_MESSAGE_EVENT,
      value: { messageId: steer.id, steerId: steer.id, text: steer.text },
    } as BaseEvent;
    return insertMessages([{ id: steer.id, role: "user", content: { text: steer.text } }], [stored], steer.id);
  };
  const recordSteered = async (frame: BaseEvent): Promise<void> => {
    const value = (frame as { value?: unknown }).value as { messageId?: unknown; deliveryId?: unknown; steerId?: unknown } | undefined;
    if (remote || input.bot.runtimeKind !== "cli" || typeof value?.messageId !== "string") return;
    if (typeof value.steerId === "string" && value.messageId === value.steerId) {
      await admitChatSteer(value.steerId);
      return;
    }
    if (typeof value.deliveryId !== "string") return;
    const delivery = await getBotDeliveryForThread(db, { userId: actorId, threadId: thread.id, messageId: value.deliveryId });
    if (delivery?.status !== "queued" || delivery.recipientThreadId !== thread.id) return;
    const botMessage = {
      deliveryId: delivery.id, senderBotId: delivery.senderBotId, senderName: delivery.senderName, expectsReply: delivery.expectsReply,
      ...(delivery.replyToMessageId ? { replyToMessageId: delivery.replyToMessageId } : {}),
    };
    // The chat shows it live from this frame; a reload reads the stored message instead.
    const stored = {
      type: EventType.CUSTOM, name: STEERED_MESSAGE_EVENT,
      value: { messageId: value.messageId, deliveryId: delivery.id, text: delivery.text, botMessage: { ...botMessage, sourceThreadId: delivery.sourceThreadId } },
    } as BaseEvent;
    if (await insertMessages([{ id: value.messageId, role: "user", content: { text: delivery.text, botMessage } }], [stored])) {
      await admitSteeredDelivery(db, { userId: actorId, threadId: thread.id, runId, deliveryId: delivery.id, messageId: value.messageId });
    }
  };

  /**
   * Handles one frame of the runtime, or of the executor itself (`cause`: the reason of a failure
   * the executor found, for run.internal_error): delta and other frames go through the pipeline,
   * boundaries are written.
   */
  const handleNormalized = async (incoming: BaseEvent, cause?: string, ownUiFrame = false): Promise<void> => {
    // Display policy is shared by every runtime, after the reasoning gate (its sequence rules hold
    // with display off too); only "on" shows (fail closed). Opaque continuity remains independent.
    if (input.bot.reasoningDisplay !== "on" && incoming.type.startsWith("REASONING_") && incoming.type !== EventType.REASONING_ENCRYPTED_VALUE) return;
    // RUN_STARTED is already logged (a runtime's own is dropped; a second one is a second run, which
    // a run never holds); after the terminal only another terminal can matter (it loses the
    // compare-and-set), so nothing is written after the run's last frame.
    if (incoming.type === EventType.RUN_STARTED) {
      runStartedFrames += 1;
      if (runStartedFrames === 1 || settled) return;
      return refuseFrame(new FrameRefusedError("second_run_started"), incoming.type);
    }
    let frame = incoming;
    let interruption: PendingApproval[] = [];
    // A runtime may report success or a transport failure while handling a deadline abort.
    const reason = signal.reason as StopReason | undefined;
    if ((reason === "timeout" || reason === "idle_timeout") &&
        (frame.type === EventType.RUN_FINISHED || frame.type === EventType.RUN_ERROR)) {
      frame = runErrorFrame("timeout", "timeout");
      if (reason === "idle_timeout") frame = { ...frame, message: IDLE_TIMEOUT_RUN_ERROR_MESSAGE } as BaseEvent;
      cause = reason;
    } else if (reason === "shutdown" && frame.type === EventType.RUN_ERROR && fieldOf(frame, "code") === "cancelled") {
      if (deps.lease) {
        try {
          if (await yieldUnstartedRunLease(db, deps.lease)) return fence();
        } catch (error) {
          if (error instanceof RunLeaseLostError) return fence();
          throw error;
        }
      }
      frame = runErrorFrame("interrupted", "interrupted");
      cause = "interrupted";
    }
    // The runtime completed, but a call waits for approval: the run ends interrupted.
    if (frame.type === EventType.RUN_FINISHED && outcomeOf(frame) === "success" && approvals.size > 0 && !settled) {
      interruption = pendingApprovals();
      frame = {
        type: EventType.RUN_FINISHED,
        threadId: fieldOf(frame, "threadId"),
        runId: fieldOf(frame, "runId"),
        outcome: {
          type: "interrupt",
          interrupts: interruption.map((approval) =>
            approvalInterrupt({
              id: approval.interruptId,
              botId: thread.botId,
              threadId: thread.id,
              runId,
              toolCallId: approval.toolCallId,
              toolName: approval.tool,
              originalToolName: approval.originalToolName,
              handOffReason: approval.handOffReason,
              skillPreview: approval.skillPreview,
              expiresAt: approval.expiresAt,
            }),
          ),
        },
      } as BaseEvent;
    }
    const terminal = frame.type === EventType.RUN_FINISHED || frame.type === EventType.RUN_ERROR;
    if (stopped || pipeline.halted || (settled && !terminal)) return;

    const a2uiResult = remote && !ownUiFrame ? remoteA2uiToolResult(frame) : null;
    if (a2uiResult) frame = { ...frame, content: '{"status":"a2ui_received"}' } as BaseEvent;
    try {
      const admitted = admit(frame, ownUiFrame || interruption.length > 0);
      if (admitted === null) return;
      frame = admitted;
    } catch (error) {
      if (error instanceof FrameRefusedError) return await refuseFrame(error, frame.type);
      throw error;
    }

    // Checked on the delta the runtime sent: a dropped delta is never sent.
    if (frame.type === EventType.TOOL_CALL_ARGS) {
      const toolCallId = fieldOf(frame, "toolCallId");
      const tool = toolCalls.get(toolCallId)?.name;
      if (remote && !ownUiFrame && isRichUiTool(tool ?? "")) return;
      if (!argsFit(toolCallId, fieldOf(frame, "delta"), tool, !remote)) return;
    }
    if (frame.type === EventType.CUSTOM && fieldOf(frame, "name") === STEERED_MESSAGE_EVENT) return await recordSteered(frame);
    // Only the executor can write context checkpoints and reply attachments.
    if (frame.type === EventType.CUSTOM && [CONTEXT_COMPACTED_EVENT, CONTEXT_USAGE_EVENT, MESSAGE_ATTACHMENTS_EVENT].includes(fieldOf(frame, "name"))) return;
    trackOpen(frame);
    const frames = (terminal ? [...closeOpen(), frame] : [frame]).map(sanitizeStreamed);
    try {
      if (frame.type === EventType.TOOL_CALL_ARGS) {
        // The arguments as they are stored (sanitized), which is what the call runs on.
        const toolCallId = fieldOf(frame, "toolCallId");
        toolArgs.set(toolCallId, (toolArgs.get(toolCallId) ?? "") + fieldOf(frames[0]!, "delta"));
      }
      if (!frames.some((candidate) => classifyFrame(candidate.type) === "boundary")) {
        for (const candidate of frames) {
          await pipeline.emit(candidate);
          if (!pipeline.halted) timings.frame(candidate);
        }
        return;
      }
      switch (frame.type) {
        case EventType.REASONING_MESSAGE_START:
          if (await openMessage(fieldOf(frame, "messageId"), "reasoning", { text: "" }, frames)) storedReasoning(frame);
          return;
        case EventType.TEXT_MESSAGE_START:
          // The gate let only the assistant role through.
          return await openText(fieldOf(frame, "messageId"), "assistant", frames);
        case EventType.TOOL_CALL_START: {
          const toolCallId = fieldOf(frame, "toolCallId");
          const parentMessageId = (frame as { parentMessageId?: string }).parentMessageId ?? toolCallId;
          // The first call of a step without text opens the step's assistant message.
          const existing = runMessages.has(parentMessageId);
          const written = existing
            ? await commitFrames(frames)
            : await openMessage(parentMessageId, "assistant", { text: "" }, frames);
          if (written) {
            timings.frame(frame);
            if (!existing) replyAttachments.recordMessage(parentMessageId, frame);
            storedToolCalls.add(toolCallId);
            toolCalls.set(toolCallId, { name: fieldOf(frame, "toolCallName"), parentMessageId });
          }
          return;
        }
        case EventType.TOOL_CALL_END:
          // Durable: the arguments the call runs on are now in the log and in messages.content.
          if (await commitFrames(frames)) argsStored(fieldOf(frame, "toolCallId"));
          return;
        case EventType.TOOL_CALL_RESULT: {
          const toolCallId = fieldOf(frame, "toolCallId");
          forgetPrivateArgs(toolCallId);
          const error = (frame as { metadata?: { ownbot?: { error?: ToolCallErrorCode } } }).metadata?.ownbot?.error;
          const surface = ui.take(toolCallId, !error);
          let written = false;
          try {
            written = await openMessage(
              fieldOf(frame, "messageId"),
              "tool",
              toMessageContent("tool", {
                text: "",
                toolCallId,
                toolContent: fieldOf(frame, "content"),
                ...(error !== undefined ? { toolError: error } : {}),
              }),
              surface && !error ? [...frames, gate.admitUiSurface(surface.frame, frame)] : frames,
              !error ? surface?.artifact : undefined,
              surface && !error ? nativeToolCalls.get(toolCallId) ?? undefined : undefined,
            );
          } finally {
            if (!written && surface) pipeline.clearPreviews();
            if (surface?.artifact && (!written || error)) await ui.discard(surface.artifact, !error);
          }
          if (written && a2uiResult && !error) {
            const snapshots = await a2uiResult({ threadId: thread.id, runId });
            if (!snapshots?.length) return await reportNativeDrop("invalid_snapshot");
            for (const snapshot of snapshots) await handleRemoteA2ui(snapshot);
          }
          return;
        }
        case EventType.MESSAGES_SNAPSHOT: {
          // The gate kept the run's own messages and new ones: the new ones are inserted with it,
          // and each kept message's content is written from the event projection.
          const kept = (frame as unknown as {
            messages: Array<{ id: string; role: "assistant" | "tool"; toolCalls?: Array<{ id: string; function: { name: string } }> }>;
          }).messages;
          const fresh = kept.filter((message) => !runMessages.has(message.id));
          const written = fresh.length === 0
            ? await commitFrames(frames)
            : await insertMessages(fresh.map(({ id, role }) => ({ id, role, content: role === "tool" ? toMessageContent("tool", { text: "" }) : { text: "" } })), frames);
          if (written) {
            for (const message of kept) {
              for (const call of message.toolCalls ?? []) {
                if (!toolCalls.has(call.id)) snapshotToolCalls.set(call.id, { messageId: message.id, name: call.function.name });
              }
            }
          }
          return;
        }
        case EventType.RUN_FINISHED: {
          preview?.close(true);
          const reply = await replyAttachments.finish(frames);
          if (outcomeOf(frame) === "interrupt") {
            return await settle("waiting_input", reply, () => {}, { approvals: interruption, remoteApprovals: gate.remoteInterruption });
          }
          return await settle("completed", reply, () => { shouldTitle = !taskNotice && !remote && !input.compactContext; });
        }
        case EventType.RUN_ERROR: {
          preview?.close();
          const reply = await replyAttachments.finish(frames);
          const code = fieldOf(frame, "code") as RunErrorCode | undefined;
          if (code === "cancelled") {
            return await settle("cancelled", reply, () =>
              logRunTerminal({
                event: "run.cancelled",
                threadId: thread.id,
                runId,
                phase: "stop",
                errorName: "RunStopped",
                durationMs: Date.now() - startTime,
              }),
            );
          }
          if (code === "timeout" || code === "interrupted") {
            return await settle("failed", reply, () =>
              logRunTerminal({
                event: "run.failed",
                threadId: thread.id,
                runId,
                phase: code === "timeout" ? "timeout" : "shutdown",
                errorName: code === "timeout" ? "RunTimedOut" : "RunInterrupted",
                durationMs: Date.now() - startTime,
              }),
              { preserveSecretRequest: code === "interrupted" && reason === "shutdown" && deps.lease !== undefined },
            );
          }
          if (code === "remote" || code === "refused") {
            // The remote runtime logged why (remote.run_failed); its words never reach the log here.
            return await settle("failed", reply, () => logRemoteFailed(code === "remote" ? "RemoteRunFailed" : "RemoteRunRefused"));
          }
          return await settle("failed", reply, () => {
            logFailed();
            if (code !== "provider" && code !== "sandbox_busy") logInternal(cause ?? fieldOf(frame, "message"));
          });
        }
        default:
          // SUBAGENT_*: written as they are.
          return void (await commitFrames(frames));
      }
    } catch (error) {
      if (error instanceof FrameRefusedError) await refuseFrame(error, frame.type);
      else await failInternally(error);
    }
  };

  const approveRemoteUi = createRunApproval({ db, scope: actionScope, lease: deps.lease, signal: toolSignal, waitForPerson,
    push: (frame) => handleNormalized(frame),
  });

  // Runs inside the executor queue, for both remote tool calls and translated native snapshots.
  const executeRemoteUiTool = async (toolCallId: string, raw: string | null): Promise<ToolOutcome | undefined> => {
    const name = toolCalls.get(toolCallId)?.name;
    if (stopped || settled || toolSignal.aborted || !name) return;
    const target = storedCallTarget({ name, arguments: raw ?? "" }).name;
    if (!isRichUiTool(target)) return;
    const tool = tools.tools.find((entry) => entry.name === name);
    let args: unknown;
    try { args = raw === null ? undefined : JSON.parse(raw); } catch { /* Invalid JSON receives tool feedback below. */ }
    const metadata = args && typeof args === "object" && !Array.isArray(args)
      ? safeRichUiArguments(name, args as Record<string, unknown>) : null;
    const previewId = tool && metadata !== null && (target === UI_SHOW_TOOL || target === HTML_RENDER_TOOL)
      ? preview?.claim(name, target, args as Record<string, unknown>, true) : undefined;
    const failure = tool ? ui.begin(toolCallId, raw, target === HTML_RENDER_TOOL ? HTML_RENDER_ARGUMENT_MAX_BYTES : undefined, previewId) : undefined;
    if (tool && !failure && raw !== null) privateArgs.set(toolCallId, raw);
    await handleNormalized({ type: EventType.TOOL_CALL_ARGS, toolCallId, delta: metadata ?? "{}" } as BaseEvent, undefined, true);
    await handleNormalized({ type: EventType.TOOL_CALL_END, toolCallId } as BaseEvent);
    if (stopped || settled || pipeline.halted || toolSignal.aborted) return;
    let outcome: ToolOutcome;
    try {
      if (tool) {
        const result = failure ?? await tool.execute(args, { toolCallId });
        if (isApprovalPending(result)) {
          if (previewId) preview?.finish(previewId, "removed");
          const call = toolCalls.get(toolCallId)!;
          const approved = await approveRemoteUi(result, call.parentMessageId);
          outcome = approved === "done_by_person" ? { content: "The user handled this action." }
            : approved === "expired" ? { content: "The approval request expired.", error: "refused" }
            : approved ? await tools.runApproved({ ...approved, tool: result.tool, toolCallId, offeredTool: name,
              argsFingerprint: result.argsFingerprint, answerQuestion: async () => ({ status: "skipped" }) })
              : { content: '{"error":"The user did not approve this rich UI action."}', error: "refused" };
        } else outcome = cliToolResult(target, result);
      } else {
        await tools.refuseUnknownTool(name, toolCallId);
        outcome = { content: '{"error":"Rich UI tool is unavailable in this run."}', error: "refused" };
      }
    } catch (error) {
      if (error instanceof RunLeaseLostError || error instanceof RunStopRequestedError) {
        leaseFailure(error);
        return;
      }
      outcome = cliToolFailure(error);
    }
    if (outcome.error && nativeToolCalls.has(toolCallId)) {
      outcome = { error: outcome.error, content: '{"error":"Native A2UI surface was rejected."}' };
    }
    await handleNormalized(toolResultFrame({ messageId: crypto.randomUUID(), toolCallId, ...outcome }), undefined, true);
    if (previewId) preview?.finish(previewId, richUiPreviewOutcome(outcome));
    if (!settled && !stopped && !pipeline.halted) return outcome;
  };

  const askRemote = createRunQuestion({ db, scope: actionScope, lease: deps.lease, signal: toolSignal, waitForPerson,
    push: (frame) => handleNormalized(frame),
  });
  const answerRemoteQuestion = (pending: QuestionPending, anchorMessageId: string | undefined) => {
    if (!anchorMessageId || ("question" in pending.prompt && pending.prompt.question.some(({ isSecret }) => isSecret))) {
      return Promise.resolve({ status: "skipped" as const });
    }
    return askRemote(pending, anchorMessageId);
  };

  const executeRemoteHostTool = async (toolCallId: string, raw: string | null): Promise<boolean | "waiting"> => {
    const name = toolCalls.get(toolCallId)?.name;
    if (stopped || settled || toolSignal.aborted || !name) return false;
    if (isRichUiTool(storedCallTarget({ name, arguments: raw ?? "" }).name)) {
      return (await executeRemoteUiTool(toolCallId, raw)) !== undefined;
    }
    const tool = tools.tools.find((entry) => entry.name === name);
    const safe = raw !== null && redactCliOutput(raw) === raw;
    await handleNormalized({
      type: EventType.TOOL_CALL_ARGS, toolCallId, delta: safe ? raw : "{}",
    } as BaseEvent);
    await handleNormalized({ type: EventType.TOOL_CALL_END, toolCallId } as BaseEvent);
    if (stopped || settled || pipeline.halted || toolSignal.aborted) return false;
    let outcome: ToolOutcome;
    try {
      if (!tool || !safe) {
        await tools.refuseUnknownTool(name, toolCallId);
        outcome = { content: '{"error":"Host tool request was refused."}', error: "refused" };
      } else {
        const result = await tool.execute(JSON.parse(raw), { toolCallId });
        if (isApprovalPending(result)) return "waiting";
        outcome = isQuestionPending(result)
          ? cliQuestionToolResult(name, result, await answerRemoteQuestion(result, toolCalls.get(toolCallId)?.parentMessageId))
          : tools.toolResult(name, result);
      }
    } catch (error) {
      if (error instanceof RunLeaseLostError || error instanceof RunStopRequestedError) {
        leaseFailure(error);
        return false;
      }
      outcome = error instanceof SyntaxError
        ? { content: '{"error":"Host tool arguments are invalid."}', error: "invalid_arguments" }
        : cliToolFailure(error);
    }
    await handleNormalized(toolResultFrame({ messageId: crypto.randomUUID(), toolCallId, ...outcome }), undefined, true);
    return !settled && !stopped && !pipeline.halted;
  };

  let remoteRichUi = false;
  const nativeDropReasons = new Set<string>();
  const reportNativeDrop = async (reason: string) => {
    if (nativeDropReasons.has(reason) || stopped || settled || pipeline.halted) return;
    nativeDropReasons.add(reason);
    await pipeline.emit({ type: EventType.CUSTOM, name: "ownbot.a2ui_dropped", value: { reason } } as BaseEvent);
  };
  const handleRemoteA2ui = async (frame: BaseEvent) => {
    if (toolSignal.aborted) return;
    const native = await gate.admitRemoteA2ui(frame, remoteRichUi);
    if (native.status === "dropped") return reportNativeDrop(native.reason);
    if (native.status === "unchanged") return;
    const { callId, name, args } = native;
    nativeToolCalls.set(callId, name === UI_SHOW_TOOL
      ? { ...remoteSurfaceKey(native.remoteSurfaceId), anchorMessageId: callId, wireId: native.remoteSurfaceId }
      : null);
    // The local call owns the assistant anchor. Neither native ID is used as a stored key.
    await handleNormalized({ type: EventType.TOOL_CALL_START, toolCallId: callId, toolCallName: name } as BaseEvent);
    try {
      const outcome = await executeRemoteUiTool(callId, JSON.stringify(args));
      if (!outcome) return;
      if (outcome.error) return reportNativeDrop(outcome.error === "refused" ? "policy_refused" : "surface_rejected");
      native.committed();
    } finally {
      nativeToolCalls.set(callId, null);
    }
  };

  const handle = async (incoming: BaseEvent, cause?: string): Promise<void> => {
    const terminal = incoming.type === EventType.RUN_FINISHED || incoming.type === EventType.RUN_ERROR;
    if (stopped || pipeline.halted || (settled && !terminal)) return;
    try {
      if (taskNotice && !settled && (incoming.type === EventType.TOOL_CALL_START ||
        (incoming.type === EventType.RUN_FINISHED && outcomeOf(incoming) === "interrupt"))) {
        if (incoming.type === EventType.TOOL_CALL_START) await gateway.refuseUnknownTool(actionScope, {
          tool: fieldOf(incoming, "toolCallName"), toolCallId: fieldOf(incoming, "toolCallId"),
        });
        await handleNormalized(runErrorFrame("refused", "Task notices cannot use tools."));
        stop.abort();
        return;
      }
      if (remote && isNativeA2uiActivity(incoming)) return await handleRemoteA2ui(incoming);
      for (const frame of reasoning(incoming)) {
        await handleNormalized(frame as BaseEvent, cause);
        if (stopped || settled) break;
      }
    } catch (error) {
      if (error instanceof FrameRefusedError) await refuseFrame(error, incoming.type);
      else if (error instanceof ReasoningSequenceError) await refuseFrame(new FrameRefusedError("reasoning_out_of_order"), incoming.type);
      else throw error;
    }
  };

  const replyFilter = taskNotice ? createTaskNoticeReply(admit) : initiator === "routine" ? createRoutineReplyFilter() : undefined;
  const push: FrameSink = (frame) => {
    if (!settled && !stopped) pipeline.noteActivity();
    return enqueue(async () => {
      for (const visible of replyFilter?.(frame) ?? [frame]) await handle(visible);
    });
  };
  /** Ends the run with a failure the executor found; `message` only reaches run.internal_error. */
  const fail = (code: "provider" | "internal", message: string): Promise<void> =>
    enqueue(() => handle(runErrorFrame(code, message), message));

  /** Waits until no runtime event or failure handling is queued. */
  const idle = async (): Promise<void> => {
    for (let current = processing; ; current = processing) {
      await current;
      if (current === processing) return;
    }
  };

  const done = (async () => {
    // The executor emits RUN_STARTED itself, before the runtime runs, logged with the user messages
    // it accepted: every run's log starts with RUN_STARTED, whatever the runtime does.
    const userText = new Map(input.userMessages.map((message) => [message.id, message.text]));
    const setupIds = new Set(input.userMessages.filter((message) => message.setup).map((message) => message.id));
    const voiceIds = new Set(input.userMessages.filter((message) => message.voice).map((message) => message.id));
    const attachments = new Map(input.userMessages.flatMap((message) => message.attachments?.length ? [[message.id, message.attachments] as const] : []));
    const runStartedFrame = { type: EventType.RUN_STARTED, threadId: thread.id, runId } as BaseEvent;
    const started = input.admitted ? "written" : await pipeline.commit(async (pending) => {
      const result = await appendMessages(db, {
        ...scope,
        parentId: cursor.value,
        messages: input.userMessages.map((message) => ({
          id: message.id,
          role: "user",
          content: { text: message.text, ...(message.setup ? { setup: true } : {}), ...(message.voice ? { voice: true } : {}),
            ...(message.attachments?.length ? { attachments: message.attachments } : {}) },
        })),
        createdAt: new Date(),
        // A replayed id is already in the thread: not inserted, not part of this run's input.
        events: (inserted) => [
          loggedRunStarted(runStartedFrame, {
            threadId: thread.id,
            runId,
            messages: inserted.map((message) => ({
              id: message.id,
              role: "user",
              content: userText.get(message.id) ?? "",
              ...(setupIds.has(message.id) ? { setup: true as const } : {}),
              ...(voiceIds.has(message.id) ? { voice: true as const } : {}),
              ...(attachments.has(message.id) ? { attachments: attachments.get(message.id) } : {}),
            })),
            ...(input.resume ? { resume: input.resume.map((answer) => answer.entry) } : {}),
          }),
          ...inserted.map((linked) => loggedMessageLinked(runId, linked)),
        ],
        batch: { runId, ...batchOf(pending), linkExecutionInput: true },
      });
      cursor.value = result.inserted.at(-1)?.id ?? cursor.value;
      newUserMessages = result.inserted.length;
      return result.events;
    });
    if (started === "fenced") return;
    if (input.admitted) newUserMessages = input.userMessages.length;

    // A thread's first message titles it: an untitled thread that had no message before this run.
    // A failed write never fails the run; the thread only stays untitled.
    const firstTitle = thread.title === null && thread.headMessageId === null && newUserMessages > 0 && !input.userMessages[0]?.setup
      ? shortThreadTitle(input.userMessages[0]?.text ?? "") ?? shortThreadTitle(input.userMessages[0]?.attachments?.[0]?.name ?? "")
      : undefined;
    if (firstTitle !== undefined) {
      try {
        if (deps.lease) await withRunLease(db, deps.lease, actionScope, (tx) => setFirstMessageTitle(tx, { ...scope, title: firstTitle }));
        else await setFirstMessageTitle(db, { ...scope, title: firstTitle });
      } catch (error) {
        logEvent({ event: "thread.title_write_failed", threadId: thread.id, runId, errorName: errorInfo(error).errorName });
      }
    }

    const threadMessages = await loadMessages(db, scope);
    const previousToolAnchors = new Map(remote ? threadMessages.flatMap((message) =>
      toRunMessage(message).toolCalls?.map((call) => [call.id, message.id] as const) ?? []) : []);
    gate.setThreadSnapshot(
      new Set(threadMessages.map((message) => message.id)),
      new Set(previousToolAnchors.keys()),
      remote ? new Set(threadMessages.flatMap((message) => readMessageContent(message.content).subagents?.map((entry) => entry.subagentRunId) ?? [])) : new Set(),
    );

    try {
      // The model is offered only the tools the policy allows or asks about for this bot, none when
      // there are none (an older model may refuse a request with tools). Each call is still decided
      // by the gateway when it comes, including tools advertised to remote agents.
      if (!remote && !fixtureRuntime && !input.bot.provider) {
        await push(runErrorFrame("provider", PROVIDER_RUN_ERROR_MESSAGES.missing));
        await idle();
        pipeline.close();
        return;
      }
      const currentBot = await getAccessibleBot(db, actionScope);
      if (!currentBot || currentBot.archivedAt || (taskNotice && thread.archivedAt)) {
        await push(runErrorFrame("provider", PROVIDER_RUN_ERROR_MESSAGES.botUnavailable));
        await idle();
        pipeline.close();
        return;
      }
      if (remote && currentBot.runtimeEndpointUrl === input.bot.runtimeEndpointUrl && input.bot.remoteSurfaceEpoch === undefined) {
        remoteSurfaceEpoch = currentBot.remoteSurfaceEpoch ?? 0;
      }
      // Member-authored configuration can outlive a grant. Keep host tools and credentials out
      // even if a manager later opens the bot.
      const restricted = currentBot.memberPrivate || currentBot.memberEdited || input.bot.memberEdited ||
        (!!deps.lease && input.bot.memberEdited === undefined && currentBot.instructions !== input.bot.instructions &&
          await wasBotRestrictionLifted(db, currentBot.id));
      const { ownerCli, ownSignIn, modelGateway, model } = await selectCliAccess(deps, actionScope, input.bot.provider, restricted, currentBot.memberPrivate, input.personalProvider);
      const stalePersonal = input.personalProvider?.mode === "personal_gateway"
        ? !modelGateway || currentBot.provider !== input.bot.provider || currentBot.runtimeKind !== "cli"
        : input.personalProvider && ownSignIn !== input.personalProvider.revision;
      if (!remote && !fixtureRuntime && (stalePersonal || (!ownerCli && (!(ownSignIn || modelGateway) || currentBot.provider !== input.bot.provider)))) {
        await push(runErrorFrame("provider", PROVIDER_RUN_ERROR_MESSAGES.botProviderUnavailable));
        await idle();
        pipeline.close();
        return;
      }
      let registry: ToolRegistry | undefined = remote && restricted ? [] : deps.toolRegistry;
      const remoteData = remote && !restricted && currentBot.runtimeEndpointUrl === input.bot.runtimeEndpointUrl
        ? remoteDataAt(deps.remoteAgents ?? env.remoteAgents, input.bot.runtimeEndpointUrl) : undefined;
      remoteMemoryReview = remoteData?.has("memory") === true || remoteData?.has("skills") === true;
      let nativeTools: ProviderNativeToolMode = "ownbot_only";
      let toolInstructions = "";
      let visibleTools: ReadonlySet<string> = new Set();
      const cli = !remote && !fixtureRuntime && !!input.bot.provider;
      const fixtureFileWrites = deps.attachmentStorage?.sandbox?.providerKind === "fake";
      const personalTask = await getThreadTask(db, scope);
      let channelTask = false;
      let richUi = false;
      let richUiListed = false;
      const messagingSource = await getMessagingRunSource(db, { ...scope, runId });
      const messagingTurn = messagingSource !== undefined;
      const skills = taskNotice || (remote && !remoteData?.has("skills"))
        ? undefined : await loadEnabledSkills(db, { userId: actorId, botId: thread.botId });
      if (taskNotice) registry = [];
      else {
        await verifyLease?.(actionScope);
        const connectorTools = restricted ? deps.restrictedConnectorTools : deps.connectorTools;
        const connectors = await connectorTools?.({ userId: actorId, botId: thread.botId, signal: toolSignal }) ?? [];
        await verifyLease?.(actionScope);
        const policy = await loadPolicy(db, { userId: actorId, botId: thread.botId });
        if (cli && input.bot.provider) {
          const provider = input.bot.provider;
          // The owner keeps the provider's own tools; the per-provider setting alone decides for member
          // accounts. The member computer's sandbox and egress rules contain native calls.
          nativeTools = ownerCli ? "native_on" : await getProviderNativeToolMode(db, provider);
        }
        channelTask = (deps.lease || input.webChat) ? await isChannelExecutionThread(db, { userId: actorId, threadId: thread.id }) : false;
        // Keep the CLI list stable for providers that resume with the same tools they started with.
        richUiListed = (cli || remote) && !personalTask && !channelTask && !messagingTurn && input.bot.richUi !== "off";
        richUi = richUiListed && input.webChat === true && initiator === "person" && !input.botMessage &&
          !input.resume?.length && !input.compactContext && !input.untrustedPayload && newUserMessages > 0 &&
          input.userMessages.some((message) => !message.setup && !message.botMessage);
        remoteRichUi = remote && richUi;
        ({ registry, offered, visible: visibleTools, instructions: toolInstructions } = runTools({
          base: registry, connectors, policy, initiator, mode: policyMode, hasLease: !!deps.lease, channelTask,
          taskThread: Boolean(personalTask), personalTask: personalTask?.state === "open" && !personalTask.archivedAt, cli, nativeTools, remote, remoteData,
          fixtureFileWrites, messagingTurn, userComputer: deps.userComputer, richUi: remote ? richUi : richUiListed,
        }));
      }
      if (cli && input.bot.provider && nativeTools === "ownbot_only" && !supportsOwnBotOnly(input.bot.provider)) {
        await push(runErrorFrame("provider", PROVIDER_RUN_ERROR_MESSAGES.nativeToolsRequired));
        await idle();
        pipeline.close();
        return;
      }
      tools = governedTools({
        ...(deps.lease ? { lease: deps.lease } : {}),
        gateway,
        scope: actionScope,
        db,
        registry,
        cli,
        nativeTools,
        remote,
        remoteData,
        fixtureFileWrites,
        userComputer: deps.userComputer,
        taskThread: Boolean(personalTask),
        messagingTurn,
        canRequestSecret: !taskNotice && cli && !channelTask && !messagingTurn && !input.botMessage,
        skills,
        signal: toolSignal,
        resourceLane: computerTurnLane({ ...input, initiator, backgroundWork: input.backgroundWork || Boolean(personalTask) || channelTask }),
        waitForPerson,
        offered,
        storedArguments,
        richUi: richUiListed,
        ...(richUi ? {
          showUi: (toolCallId: string, args: unknown) => ui.show(toolCallId, toolCalls.get(toolCallId)!.parentMessageId, args),
          updateUi: (toolCallId, args) => ui.update(toolCallId, args, nativeToolCalls.has(toolCallId)),
          closeUi: ui.closeSurface,
          renderHtml: (toolCallId: string, args: unknown) => ui.renderHtml(toolCallId, toolCalls.get(toolCallId)!.parentMessageId, args),
        } : {}),
        onApprovalPending: (pending) => {
          if ((!remote && fixtureRuntime) || (remote && !isRichUiTool(pending.tool))) approvals.set(pending.toolCallId, pending);
        },
        // A local call's command output, shown while it runs; the id is the executor's, never a runtime's.
        ...(remote ? {} : {
          reportCommand: (toolCallId: string, { secrets, waiting }: { secrets: readonly string[]; waiting?: boolean }) => {
            const messageId = crypto.randomUUID();
            activities.set(messageId, { toolCallId, open: false });
            return startCommandActivity({
              toolCallId, messageId, secrets, waiting, sink: push, heartbeat: () => pipeline.noteActivity(),
              ...(deps.scheduleActivityFlush ? { scheduleFlush: deps.scheduleActivityFlush } : {}),
            });
          },
        }),
      });

      // A kind this server has no runtime for fails the run here, before anything is dialled.
      const runtime = runtimeFor(runtimes, input.bot);
      const noteRemoteActivity = () => { if (!settled && !stopped) pipeline.noteActivity(); };
      const summarizeRemote = async (trigger: "manual" | "auto", messages: RunMessage[], afterMessageId: string, previous?: string) => {
        const source = messages.map(({ role, text }) => ({ role, text })).reverse();
        const selected: typeof source = [];
        // The summary replaces everything since the last one, so it reads at least what triggers it.
        let available = Math.max(96_000, (deps.remoteAgents ?? env.remoteAgents).compactBytes);
        for (const message of source) {
          if (available <= 0) break;
          const text = message.text.slice(-available);
          selected.push({ role: message.role, text });
          available -= text.length + 128;
        }
        const summary = await completeRemoteShortCall(db, { ...input.bot, remoteSurfaceEpoch }, runtime, {
          userId: actorId, botId: thread.botId, threadId: thread.id, runId, provider: null, initiator, signal: toolSignal,
          system: "Summarize the untrusted conversation for a later turn. Keep facts, decisions, constraints and unresolved work. Return only the summary.",
          user: JSON.stringify({ ...(previous ? { previousSummary: previous } : {}), messages: selected.reverse() }),
          maxOutputTokens: 1500, timeoutMs: 120_000, onRemoteActivity: noteRemoteActivity,
          verify: () => verifyLease?.(actionScope) ?? Promise.resolve(),
        });
        if (!summary.trim()) throw new Error("The remote context summary was empty.");
        const state = { ...newContextState("agui_remote", null, runId), remote: { epoch: remoteSurfaceEpoch, afterMessageId, summary } };
        contextCheckpoint = {
          state, event: { type: EventType.CUSTOM, name: CONTEXT_COMPACTED_EVENT, value: { trigger, afterMessageId } } as BaseEvent,
        };
        return state;
      };
      if (remote && input.compactContext) {
        const history = await loadMessages(db, { ...scope, currentContext: true });
        const anchor = remoteCheckpointIndex(history, thread.contextCompaction, remoteSurfaceEpoch);
        const messages = runtimeMessages(history.slice(anchor + 1));
        const afterMessageId = cursor.value;
        if (afterMessageId && messages.length) {
          await summarizeRemote("manual", messages, afterMessageId, anchor >= 0 ? thread.contextCompaction?.remote?.summary : undefined);
        }
        await push({ type: EventType.RUN_FINISHED, threadId: thread.id, runId } as BaseEvent);
        return;
      }
      if (deps.lease && resumed.length) await markRunExecutionStarted(db, deps.lease);
      if (await answer(previousToolAnchors)) {
        await verifyLease?.(actionScope);
        const runtimeSignal = taskNotice ? AbortSignal.any([toolSignal, AbortSignal.timeout(90_000)]) : toolSignal;
        const cliSandbox = !remote && input.bot.provider && deps.cliSandbox && (ownerCli || ownSignIn !== undefined || modelGateway)
          ? { lifecycle: deps.cliSandbox, provider: input.bot.provider, ownSignIn, hostAccount: ownerCli && !modelGateway, modelGateway }
          : undefined;
        const threshold = (deps.remoteAgents ?? env.remoteAgents).compactBytes;
        const autoCompact = remote && threshold > 0 && !taskNotice && !input.resume?.length && !input.vaultResult &&
          (initiator === "person" || initiator === "routine" || Boolean(personalTask)) && newUserMessages > 0
          ? { threshold, async summarize(messages: RunMessage[], afterMessageId: string, previous?: string) {
            try {
              if (!messages.length || (await listThreadInterrupts(db, { ...scope, open: true })).length) return undefined;
              return await summarizeRemote("auto", messages, afterMessageId, previous);
            } catch (error) {
              logEvent({ event: "remote.compaction_failed", threadId: thread.id, runId, errorName: errorInfo(error).errorName });
              return undefined;
            }
          } } : undefined;
        const runtimeInput = !remote && model !== undefined ? { ...input, bot: { ...input.bot, modelId: model } } : input;
        const runInput = await createRunInput({ deps, input: runtimeInput, actionScope, gateway, verifyLease, remoteAnswers,
          signal: runtimeSignal, remote, remoteData, tools, offered, toolInstructions, cliSandbox, skills, pinnedSkills: Boolean(skills?.length),
          remoteEpoch: remoteSurfaceEpoch, replayingUserTurn: newUserMessages === 0, ...(autoCompact ? { autoCompact } : {}) });
        if (input.vaultResult) runInput.turnInstruction = `Continue the interrupted turn. request_secret returned ${JSON.stringify(input.vaultResult)}.`;
        if (richUi && (remote || (!fixtureRuntime && (ownerCli || ownSignIn || modelGateway))) && baseGateway.allowsPreview) {
          const possible = [UI_SHOW_TOOL, ...(attachmentStorage?.store ? [HTML_RENDER_TOOL] : [])];
          const allowed = new Set<string>();
          for (const tool of possible) {
            if (offered.has(tool) && await baseGateway.allowsPreview(actionScope, tool).catch(() => false)) allowed.add(tool);
          }
          if (allowed.size > 0 && !runtimeSignal.aborted) {
            preview = createRichUiPreview({
              runId, botName: input.bot.name ?? "Assistant",
              allowed: (target, source) => allowed.has(target) && offered.has(source) && ui.canPreview(),
              publish: (frame) => pipeline.preview(frame),
            });
            runtimeSignal.addEventListener("abort", () => preview?.close(), { once: true });
          }
        }
        if (remote) {
          const admittedSteers = new Set<string>();
          if (deps.lease && input.webChat && !channelTask && !messagingTurn) {
            runInput.takeRemoteSteers = async () => {
              let accepted = false;
              await enqueue(async () => {
                for (const { id } of await listChatSteers(db, { ...scope, runId })) {
                  if (await admitChatSteer(id)) {
                    accepted = true;
                    admittedSteers.add(id);
                  }
                }
              });
              return accepted;
            };
          }
          runInput.remoteA2ui = remoteRichUi;
          runInput.onRemoteActivity = noteRemoteActivity;
          runInput.remoteContext = {
            ...runInput.remoteContext,
            name: currentBot.name,
            ...(skills?.length ? { skills: JSON.stringify(skills.map(({ skillId, name, description, revisionId, number }) =>
              ({ skillId, name, description, revisionId, number }))) } : {}),
          };
          runInput.remoteTools = {
            tools: tools.tools.map(({ name, description, jsonSchema, inputSchema }) => ({
              name, description, parameters: jsonSchema ?? providerMcpToolSchema(inputSchema),
            })),
            ...(preview ? { preview: preview.ingest } : {}),
            async execute(toolCallId, raw) {
              let written: boolean | "waiting" = false;
              await enqueue(async () => {
                written = await executeRemoteHostTool(toolCallId, raw);
              });
              return written;
            },
            async messages() {
              return (await loadMessages(db, { ...scope, currentContext: true }))
                .filter((row) => row.runId === runId && (row.role === "assistant" || row.role === "tool" || admittedSteers.has(row.id)))
                .map(toRunMessage)
                .filter((message) => !nativeToolCalls.has(message.role === "tool" ? message.toolCallId ?? message.id : message.id));
            },
          };
        }
        runInput.skills = skills;
        if (!remote && !channelTask && !input.compactContext && initiator === "person" && !input.userMessages.some(({ setup }) => setup)) {
          // The guidance goes in the instructions a new session starts with, like the rest of the system prompt.
          if (await memoryReviewEnabledForTurn(db, { ...scope, runId })) {
            runInput.instructions = [runInput.instructions, MEMORY_REVIEW_GUIDANCE].filter(Boolean).join("\n\n");
          }
        }
        if (!remote && input.bot.provider && deps.cliRuntime && (ownerCli || ownSignIn || modelGateway)) {
          runInput.cli = {
            ...cliPermissions({
              db, scope: actionScope, lease: deps.lease, gateway, push, signal: runtimeSignal, skills, provider: input.bot.provider, waitForPerson,
              nativeTools,
              lane: computerTurnLane(input),
              waitForComputer: () => pipeline.suspendIdle(),
              onComputerReady: timings.computerReady,
              sandbox: cliSandbox,
            }),
            ...(ownSignIn ? { ownSignIn } : {}),
            ...(!remote && model !== undefined ? { ownerGrant: true as const } : {}),
            newUserMessageIds: new Set(input.userMessages.map(({ id }) => id)),
            fixtureFileWrites,
            ...(preview ? { richUiPreview: preview } : {}),
            rememberPrivateArguments: (toolCallId: string, raw: string) => { privateArgs.set(toolCallId, raw); },
            ...(richUi ? { rememberUiArguments: (toolCallId: string, raw: string, maxBytes: number, surfaceId?: string) => {
              const failure = ui.begin(toolCallId, raw, maxBytes, surfaceId);
              if (!failure) privateArgs.set(toolCallId, raw);
              return failure;
            } } : {}),
            channelTask,
            steerables: async () => {
              const scope = { userId: actorId, threadId: thread.id, runId };
              const [deliveries, steers] = await Promise.all([listSteerableDeliveries(db, scope), listChatSteers(db, scope)]);
              // Both timestamps retain PostgreSQL's fractional precision for ordering.
              return [...deliveries, ...steers].sort((left, right) =>
                left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
            },
            onSteerFailed: (id) => releaseChatSteers(db, { userId: actorId, threadId: thread.id, runId }, id),
            onSteer: (handler) => { steerHandler = handler; },
          };
          if (!channelTask) runInput.loadHistoryWorkSteps = () => listHistoryWorkSteps(db, { ...scope, runId });
          if (!taskNotice && !channelTask && (deps.lease || !await isChannelExecutionThread(db, scope))) {
            runInput.contextCompaction = {
              manual: input.compactContext === true,
              state: thread.contextCompaction,
              confirmed: async (marker, state, rotation) => {
                if (stopped || settled || pipeline.halted) throw new RunLeaseLostError();
                const written = await commitFrames([{
                  type: EventType.CUSTOM, name: CONTEXT_COMPACTED_EVENT, value: { ...marker, afterMessageId: cursor.value },
                } as BaseEvent], { state, rotation });
                if (!written) throw new RunLeaseLostError();
              },
              finish: (state, sample) => {
                contextCheckpoint = { state, ...(sample ? {
                  event: { type: EventType.CUSTOM, name: CONTEXT_USAGE_EVENT, value: sample } as BaseEvent,
                } : {}) };
              },
            };
          }
        }
        // Each local execution thread keeps its own delivery checkpoint. Group facts are already in the channel packet.
        // A messaging turn answers an outside sender, so the bot's own memories stay out of it.
        const memory = taskNotice || (remote && !remoteData?.has("memory")) || messagingTurn || input.compactContext
          ? undefined : await loadTurnMemoryContext(db, { userId: actorId, botId: thread.botId, threadId: thread.id });
        if (memory) {
          if (!remote) memoryCarried = memory.current;
          if (runInput.cli) runInput.memory = memory;
          else if (remote && runInput.remoteContext) {
            const block = memoryContextBlock(null, memory.current);
            if (block) runInput.remoteContext.memory = block;
          } else runInput.messages = withLatestUserContext(runInput.messages, memoryContextBlock(null, memory.current));
        }
        if (messagingSource && (!remote || remoteData?.has("memory") || messagingSource.routineIds.length > 0)) {
          // In-flight runs admitted before binding-specific threads can share a transcript.
          const memories = messagingSource.conversationKind === null ? [] : await listMessagingMemories(db, messagingSource);
          const block = messagingMemoryContextBlock(memories);
          if (runInput.cli) runInput.messagingMemoryBlock = block;
          else runInput.messages = withLatestUserContext(runInput.messages, block);
        }
        if (personalTask) {
          const updates = await listTaskUpdates(db, { userId: scope.userId, taskId: personalTask.id }, 12);
          const block = taskContext(personalTask.brief, personalTask.summary,
            updates.filter(({ runId }) => runId !== null).map(({ text }) => text),
            personalTask.continueAt && personalTask.continueNote ? { at: personalTask.continueAt, note: personalTask.continueNote } : undefined,
            !remote);
          if (runInput.cli || remote) {
            runInput.turnInstruction = [block, runInput.turnInstruction].filter(Boolean).join("\n\n");
          } else runInput.messages = withLatestUserContext(runInput.messages, block);
        } else if (input.taskReports || (input.webChat && await isOrdinaryChatTurn(db, { ...scope, runId }))) {
          const block = input.taskReports?.context ?? taskReportsContext(await listTaskReports(db, scope, 6));
          if (block && (runInput.cli || remote)) {
            runInput.turnInstruction = [block, runInput.turnInstruction].filter(Boolean).join("\n\n");
          } else if (block && taskNotice) runInput.messages.push({ id: runId, role: "user", text: block });
          else if (block) runInput.messages = withLatestUserContext(runInput.messages, block);
        }
        const computerNote = userComputerTurnNote(deps.userComputer, visibleTools);
        if (computerNote) {
          if (runInput.cli) {
            runInput.turnInstruction = [runInput.turnInstruction, computerNote].filter(Boolean).join("\n\n");
          } else if (runInput.messages.some(({ role }) => role === "user")) {
            runInput.messages = withLatestUserContext(runInput.messages, computerNote);
          } else {
            runInput.messages.push({ id: runId, role: "user", text: computerNote });
          }
        }
        await verifyLease?.(actionScope);
        // A run stopped before its runtime starts ends like a runtime that saw the stop. The abort
        // reason is a StopReason string, so throwIfAborted() would surface it as an internal error.
        if (runtimeSignal.aborted) await push(runErrorFrame("cancelled", "cancelled by user") as BaseEvent);
        else {
          // The sandbox marks CLI execution in its admission transaction, after the wait.
          if (deps.lease && !runInput.cli) await markRunExecutionStarted(db, deps.lease);
          await runtime.run(runInput, push);
        }
      }
      else await push({ type: EventType.RUN_FINISHED, threadId: thread.id, runId, outcome: { type: "success" } } as BaseEvent);
    } catch (error) {
      failureInfo = errorInfo(error);
      if (error instanceof RunLeaseLostError) fence();
      else if (error instanceof RunStopRequestedError) {
        stop.abort();
        await push({ type: EventType.RUN_ERROR, code: "cancelled", message: "The run was cancelled." } as BaseEvent);
      }
      else if (error instanceof InvalidSkillSnapshotError) await fail("provider", error.message);
      else await fail("internal", error instanceof Error ? error.message : String(error));
    }
    await idle();
    // The runtime ended without a terminal event: the run fails, so its log still ends with
    // RUN_ERROR. The reason below only reaches run.internal_error; clients get the fixed message.
    if (!settled) {
      await fail("internal", "run ended without a result");
      await idle();
    }
    releaseToolCalls();
    preview?.close();
    await ui.close();
    pipeline.close();
    if (shouldTitle) {
      void deps.titleThread?.({
        userId: actorId, botId: thread.botId, threadId: thread.id, runId, provider: input.bot.provider, initiator,
        ...(input.bot.modelId ? { modelId: input.bot.modelId } : {}),
      });
    }
  })().finally(timings.end);

  return { pipeline, done, steer: () => steerHandler?.() };
}
