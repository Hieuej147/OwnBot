import { userComputerForRun, type UserComputerGateway } from "./user-computer-gateway.ts";
import { ATTACHMENTS_MAX_COUNT, RunScopeSchema, usesUserComputerScreenControl, type Attachment, type RunScope, type UserComputerRun } from "@ownbot/contracts";
import { eligibleUserComputerRun, isDirectUserComputerGroupTurn, listUserComputers, dispatchTaskContinuation, dispatchTaskNotice, dispatchTaskStart } from "@ownbot/db";
import type { BackgroundJobHandlers, JobWorkerHost, SecretStore } from "@ownbot/adapter-kit";
import type { MemoryEmbedder } from "@ownbot/adapters";
import { discardEndedRunMemoryChanges, recoverRoutine, deferEarlyRoutineWakeup, dispatchBotDelivery, dispatchChatQueue, dispatchChannelTask, expireTeachSession, postChannelTaskResult, relayBotReply, offerDueSchedule, recordCoalescedBatch, RUN_STEER_CHANNEL, ThreadBusyError } from "@ownbot/db";
import { nextRoutineRun, ROUTINE_MIN_INTERVAL_MS } from "./schedule-timing.ts";
import { ACTOR_REVOKED_CHANNEL, INTERACTIVE_RUN_CHANNEL, RUN_STOP_CHANNEL, listQueuedInteractiveRuns, getAccessibleBot, getHostOwnerId, getThreadForUser, heartbeatRunLease, readActorRevocation, readRunLease, claimRunLease, loadExecutionIntent, pinPersonalGatewayIntent, getReadyPersonalGatewayRevision, markRoutineExecutionStarted, retireBackgroundJob, settleQueuedRunStop, stageMissingBotMemoryEmbeddings, withCompletedRunFence, insertUsageRecord, setGeneratedTitle } from "@ownbot/db";
import { env } from "../env.ts";
import { startClaimedRun, type RunExecutorDeps } from "../executor/run-executor.ts";
import { admitRun, wakeCommittedInteractiveRun } from "../executor/admit-run.ts";
import { RunRefusedError } from "../executor/run-errors.ts";
import { recoverWorkerLeases } from "../executor/lease-recovery.ts";
import type { RunRegistry } from "../executor/run-registry.ts";
import type { ProviderShortCall } from "../executor/provider-short-call.ts";
import { createThreadTitler } from "../executor/thread-title.ts";
import { logEvent } from "../logging/logger.ts";
import { channelTaskMessage } from "./channels.ts";
import { routeChannelSend } from "./channel-routing.ts";
import { summarizeChannel } from "./channel-summary.ts";
import { reviewMemory } from "./memory-review.ts";
import { deleteRemoteConversation } from "./remote-conversation-deletion.ts";
import { createMemorySyncHandler } from "./semantic-memory.ts";
import type { SubscribeRunEvents } from "./event-tail.ts";
import { createRunPreviewPublisher } from "./run-preview-notifications.ts";
import { taskNoticeContext } from "../executor/task-context.ts";
import { modelGatewayDeployment } from "../executor/model-gateway.ts";
import { resolveProviderAccess } from "../executor/provider-access.ts";
import { createInteractiveAdmission, sampleWorkerMemory } from "./interactive-admission.ts";
import { createStartupAdmission } from "./startup-admission.ts";
import type { RunStartupAdmission } from "@ownbot/db";

export function createRunWorker(deps: RunExecutorDeps & { runs: RunRegistry; host: JobWorkerHost; listen?: SubscribeRunEvents; owner?: string; shortCall?: ProviderShortCall; messagingDeliver?: BackgroundJobHandlers["messaging.deliver"]; abortMessagingForActor?: (userId: string) => void; memoryEmbedder?: MemoryEmbedder; userComputers?: UserComputerGateway; remoteSecrets?: Pick<SecretStore, "load"> }, startupOverride?: RunStartupAdmission) {
  const owner = deps.owner ?? crypto.randomUUID();
  const leaseMs = 30_000;
  const active = new Map<string, { userId: string; check(): Promise<void> }>();
  const previews = deps.listen ? createRunPreviewPublisher(deps.db) : undefined;
  let subscription: { unlisten(): Promise<void> } | undefined;
  let recoveryTimer: ReturnType<typeof setInterval> | undefined;
  let recovering: Promise<unknown> | undefined;
  let stopping = false;
  const interactive = new Map<string, Promise<void>>();
  const memory = createStartupAdmission(owner);
  const startup = startupOverride ?? memory;
  const admission = createInteractiveAdmission(env.maxInteractiveRuns, sampleWorkerMemory, memory.observeWorkerMemory);
  const reportRecoveryFailure = () => logEvent({ event: "queue.reconcile_failed" });

  function hasInteractiveCapacity(): boolean {
    return admission.hasCapacity(interactive.size, stopping);
  }

  function wakeRun(scope: RunScope): Promise<void> {
    const key = `${scope.threadId}:${scope.runId}`;
    const running = interactive.get(key);
    if (running) return running;
    if (!hasInteractiveCapacity()) return Promise.resolve();
    const execution = execute(scope).finally(() => interactive.delete(key));
    interactive.set(key, execution);
    return execution;
  }

  function receiveWake(payload: string) {
    try {
      const scope = RunScopeSchema.safeParse(JSON.parse(payload));
      if (scope.success) void wakeRun(scope.data).catch(reportRecoveryFailure);
    } catch { /* Hints are disposable. The recovery scan reads durable intents. */ }
  }

  // Recovery settles runs without finishRun; their held memory changes are dropped after it.
  const recover = () => recovering ??= (async () => {
    await recoverWorkerLeases(deps.db);
    const stopped = await listQueuedInteractiveRuns(deps.db, { stopping: true, limit: 100 });
    for (const scope of stopped) await settleQueuedRunStop(deps.db, scope);
    if (hasInteractiveCapacity()) {
      const queued = await listQueuedInteractiveRuns(deps.db, { stopping: false, limit: Math.min(100, env.maxInteractiveRuns) });
      for (const scope of queued) {
        if (!hasInteractiveCapacity()) break;
        void wakeRun(scope).catch(reportRecoveryFailure);
      }
    }
    await discardEndedRunMemoryChanges(deps.db);
  })().finally(() => { recovering = undefined; });
  async function execute(scope: RunScope, receipt?: Parameters<BackgroundJobHandlers["run.continue"]>[1]): Promise<void> {
    const renewInterval = leaseMs / 3;
    const claimStartedAt = performance.now();
    let renewAt = claimStartedAt + renewInterval;
    const lease = await claimRunLease(deps.db, {
      ...scope, owner, durationMs: leaseMs, receipt, startup, trackRuntimeStart: true, maxConcurrent: receipt ? env.routines.maxConcurrent : undefined,
      maxInteractive: receipt ? undefined : env.maxInteractiveRuns,
    });
    if (lease === "busy") return;
    if (lease === "stopping") {
      if (await settleQueuedRunStop(deps.db, scope, receipt) && receipt) await retireBackgroundJob(deps.db, receipt);
      return;
    }
    if (!lease || lease === "finished") {
      if (receipt) await retireBackgroundJob(deps.db, receipt);
      return;
    }
    const intent = await loadExecutionIntent(deps.db, scope);
    const thread = await getThreadForUser(deps.db, scope);
    if (!intent || !thread) throw new Error("Claimed execution intent is missing");
    const deployment = modelGatewayDeployment();
    if (deployment !== undefined) await pinPersonalGatewayIntent(deps.db, lease, intent, deployment);
    if (receipt) await markRoutineExecutionStarted(deps.db, lease);
    let checking: Promise<void> | undefined;
    let monitorClosed = false;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    const stopRun = (reason: "stop" | "shutdown") => {
      if (monitorClosed) return;
      monitorClosed = true;
      clearTimeout(expiryTimer);
      deps.runs.stop({ ...scope, reason });
    };
    const armExpiry = (requestedAt: number) => {
      clearTimeout(expiryTimer);
      // Measure from before the DB request, so a slow or hung response never extends local authority.
      expiryTimer = setTimeout(() => stopRun("shutdown"), Math.max(0, requestedAt + leaseMs - performance.now()));
      expiryTimer.unref();
    };
    const check = () => checking ??= (async () => {
      if (monitorClosed) return;
      const requestedAt = performance.now();
      const renew = requestedAt >= renewAt;
      let state: Awaited<ReturnType<typeof readRunLease>>;
      try {
        state = renew ? await heartbeatRunLease(deps.db, lease, leaseMs) : await readRunLease(deps.db, lease);
      } catch {
        // Retry a failed observation within the confirmed lease. Effects still require a fresh fence.
        if (!monitorClosed) logEvent({ event: "run.lease_check_failed", runId: scope.runId, threadId: scope.threadId, operation: renew ? "renew" : "read" });
        return;
      }
      if (monitorClosed) return;
      if (!state) return stopRun("shutdown");
      if (state.stopRequested) return stopRun("stop");
      if (renew) {
        renewAt = requestedAt + renewInterval;
        armExpiry(requestedAt);
      }
      try {
        const bot = await getAccessibleBot(deps.db, { userId: scope.userId, botId: thread.botId });
        const provider = intent.bot.provider;
        const personal = intent.bot.personalProvider;
        const personalGateway = personal?.mode === "personal_gateway";
        const hostOwner = !personalGateway && bot && provider ? await getHostOwnerId(deps.db) : undefined;
        const personalValid = personalGateway && deployment === personal.deployment && provider && bot?.provider === provider && bot.runtimeKind === "cli" &&
          await getReadyPersonalGatewayRevision(deps.db, { userId: scope.userId, provider }, deployment) === personal.revision;
        const access = !personalGateway && hostOwner && provider && bot && bot.provider === provider
          ? await resolveProviderAccess(deps, scope.userId, provider, {
            botId: bot.id, workspacePrivate: bot.memberPrivate,
            restricted: bot.memberPrivate || bot.memberEdited || intent.bot.memberEdited,
          })
          : undefined;
        if (!bot || bot.archivedAt ||
            (personalGateway ? !personalValid : hostOwner && access !== "host" && access !== "shared" && access !== "own_sign_in" && access !== "owner_subscription" && access !== "owner_api_key")) {
          stopRun("stop");
        }
      } catch {
        stopRun("shutdown");
      }
    })().finally(() => { checking = undefined; });
    const key = `${scope.threadId}:${scope.runId}`;
    let timer: ReturnType<typeof setInterval> | undefined;
    const titleThread = createThreadTitler({
      db: deps.db, runtime: deps.runtime, shortCall: deps.shortCall,
      verify: () => withCompletedRunFence(deps.db, lease, async () => {}),
      writeUsage: (record) => withCompletedRunFence(deps.db, lease, (tx) => insertUsageRecord(tx, record), { accountForCompletedCall: true }),
      writeTitle: (job, title) => withCompletedRunFence(deps.db, lease, (tx) => setGeneratedTitle(tx, { userId: job.userId, threadId: job.threadId, title })),
    });
    const computerScope = { ...scope, botId: thread.botId };
    let screenComputerId: string | undefined;
    try {
      const desktop = deps.userComputers && !intent.taskReports?.notice && await eligibleUserComputerRun(deps.db, computerScope, true)
        ? await listUserComputers(deps.db, scope.userId) : [];
      const computer = desktop.find((device) => device.connected) ?? desktop[0];
      const computerGateway = deps.userComputers;
      const gateway = computer && computerGateway && userComputerForRun(computerGateway, computerScope, intent,
        Boolean(intent.backgroundWork) && await isDirectUserComputerGroupTurn(deps.db, computerScope));
      const userComputer = computer && gateway ? {
        id: computer.id,
        connected: computer.connected,
        systemInfo: computer.systemInfo,
        gateway: {
          ...gateway,
          request: ((id, request, signal, input) => {
            if (usesUserComputerScreenControl(request) || request.type === "screen.capture") screenComputerId = id;
            return gateway.request(id, request, signal, input);
          }) satisfies typeof gateway.request,
        },
      } : undefined;
      const running = startClaimedRun({
        ...deps, lease, titleThread, userComputer, semanticMemoryEnabled: deps.memoryEmbedder !== undefined,
        ...(previews ? { publishPreview: previews.publish } : {}),
        eventPipeline: { checkpointMs: 25, batchMaxBytes: 65_536, batchMaxFrames: 512, ...deps.eventPipeline },
      }, {
        actorId: scope.userId, thread, runId: scope.runId, bot: intent.bot, userMessages: intent.userMessages,
        initiator: intent.initiator, botMessage: intent.botMessage, thinkingLevel: intent.thinkingLevel, untrustedPayload: intent.untrustedPayload,
        continuesRoutine: intent.continuesRoutine, backgroundWork: intent.backgroundWork, admitted: intent.admitted, resume: intent.resume,
        compactContext: intent.compactContext, webChat: intent.webChat, personalProvider: intent.bot.personalProvider,
        taskReports: intent.taskReports,
        vaultResult: intent.vaultResult,
        surfaceAction: intent.surfaceAction,
      }, intent.resumed, intent.remote);
      active.set(key, { userId: scope.userId, check });
      timer = setInterval(() => { void check(); }, receipt ? 500 : 5_000);
      timer.unref();
      armExpiry(claimStartedAt);
      if (!receipt) void check();
      await running;
    } finally {
      monitorClosed = true;
      clearTimeout(expiryTimer);
      clearInterval(timer); active.delete(key);
      if (screenComputerId && deps.userComputers) {
        try {
          for await (const _ of deps.userComputers.request(computerScope, screenComputerId, { type: "screen.end" }, AbortSignal.timeout(5_000))) {
            // Drain the desktop cleanup response.
          }
        } catch { /* The API also monitors run eligibility. */ }
      }
    }
    if (receipt) await retireBackgroundJob(deps.db, receipt);
  }
  const admitTask: Parameters<typeof dispatchTaskStart>[3] = async (tx, { bot, thread, userMessages, initiator, runId }) => {
    try {
      await admitRun(tx, {
        actorId: thread.userId, bot, thread, runId: runId ?? crypto.randomUUID(), webChat: true,
        initiator, userMessages, backgroundWork: true,
      }, { fromTaskJob: true });
      return true;
    } catch (error) {
      if (error instanceof ThreadBusyError || (error instanceof RunRefusedError && error.reason === "interrupt_pending")) return false;
      throw error;
    }
  };
  const handlers: BackgroundJobHandlers = {
    "remote.delete": (payload, receipt) => deleteRemoteConversation(deps, payload, receipt),
    "task.notice": (scope, receipt) => dispatchTaskNotice(deps.db, scope, receipt, async (tx, { bot, thread, reports }) => {
      try {
        await admitRun(tx, {
          actorId: scope.userId, bot, thread, runId: crypto.randomUUID(), initiator: "bot",
          userMessages: [], backgroundWork: true, taskReports: { notice: true, context: taskNoticeContext(reports, true) },
        });
        return true;
      } catch (error) {
        if (error instanceof ThreadBusyError || (error instanceof RunRefusedError && error.reason === "interrupt_pending")) return false;
        throw error;
      }
    }),
    "task.start": (scope, receipt) => dispatchTaskStart(deps.db, scope, receipt, admitTask),
    "task.continue": (scope, receipt) => dispatchTaskContinuation(deps.db, scope, receipt, admitTask),
    "run.continue": execute,
    "routine.recover": (scope, receipt) => recoverRoutine(deps.db, scope, receipt, nextRoutineRun),
    "routine.wakeup": async (scope, receipt) => {
      const input = { ...scope, scheduledFor: new Date(scope.scheduledFor) };
      if (await deferEarlyRoutineWakeup(deps.db, input)) return;
      await offerDueSchedule(deps.db, { ...input, durable: true, minIntervalMs: ROUTINE_MIN_INTERVAL_MS, next: nextRoutineRun });
      await retireBackgroundJob(deps.db, receipt);
      await recordCoalescedBatch(deps.db, { userId: scope.userId, next: nextRoutineRun });
    },
    "messaging.deliver": deps.messagingDeliver ?? (async () => { throw new Error("Messaging delivery is not enabled"); }),
    "bot.reply": (scope, receipt) => relayBotReply(deps.db, scope, receipt),
    "chat.queue": async (scope, receipt) => {
      const runId = crypto.randomUUID();
      let interactive = false;
      await dispatchChatQueue(deps.db, scope, receipt, async (tx, { bot, thread, messages }) => {
        try {
          interactive = await admitRun(tx, { actorId: scope.userId, bot, thread, runId, userMessages: messages, webChat: true },
            { fromChatQueue: true, interactive: true });
          return runId;
        } catch (error) {
          if (error instanceof ThreadBusyError || error instanceof RunRefusedError) return undefined;
          throw error;
        }
      });
      if (interactive) wakeCommittedInteractiveRun(deps.db, { ...scope, runId });
    },
    "bot.delivery": (scope, receipt) => dispatchBotDelivery(deps.db, scope, receipt, async (tx, delivery) => {
      const runId = crypto.randomUUID();
      const { bot, thread, messages } = delivery;
      const userMessages = messages.map(({ text, botMessage, attachments }) => ({ id: crypto.randomUUID(), text, botMessage, attachments }));
      try {
        // A joined turn is attributed to its first message; each message keeps its own sender.
        await admitRun(tx, {
          actorId: scope.userId, bot, thread, runId, initiator: "bot", botMessage: messages[0]!.botMessage, userMessages,
        });
      } catch (error) {
        if (error instanceof ThreadBusyError || (error instanceof RunRefusedError && error.reason === "interrupt_pending")) return undefined;
        throw error;
      }
      return { runId, messageIds: userMessages.map(({ id }) => id) };
    }),
    // The person asked this bot in the channel: the run is theirs, and its answer goes back to the channel.
    "channel.task": (scope, receipt) => dispatchChannelTask(deps.db, scope, receipt, async (tx, { bot, thread, context }) => {
      const runId = crypto.randomUUID();
      const files = new Map<string, Attachment>();
      for (const message of [context.request, ...context.dependencies.map(({ message }) => message), ...(context.attachmentSources ?? [])]) {
        for (const file of message?.attachments ?? []) files.set(file.artifactId, file);
      }
      const allFiles = [...files.values()];
      const attachments = allFiles.slice(0, ATTACHMENTS_MAX_COUNT);
      const omitted = allFiles.slice(ATTACHMENTS_MAX_COUNT);
      const text = channelTaskMessage(context, bot.runtimeKind !== "agui_remote") + (omitted.length
        ? "\nAttachments left out of this turn’s delivery limit: " + JSON.stringify(omitted)
        : "");
      try {
        await admitRun(tx, {
          actorId: scope.userId, bot, thread, runId, initiator: context.task.rootInitiator, backgroundWork: true,
          userMessages: [{ id: crypto.randomUUID(), text, attachments: attachments.length ? attachments : undefined }],
        });
      } catch (error) {
        if (error instanceof ThreadBusyError || (error instanceof RunRefusedError && error.reason === "interrupt_pending")) return undefined;
        throw error;
      }
      return { runId };
    }),
    "channel.result": (scope, receipt) => postChannelTaskResult(deps.db, scope, receipt),
    "channel.route": (scope, receipt) => routeChannelSend(deps, scope, receipt),
    "channel.summary": (scope, receipt) => summarizeChannel(deps, scope, receipt),
    "memory.review": (scope, receipt) => reviewMemory({ ...deps, semanticMemoryEnabled: deps.memoryEmbedder !== undefined }, scope, receipt),
    "memory.sync": createMemorySyncHandler(deps.db, deps.memoryEmbedder),
    "teach.expire": (scope, receipt) => expireTeachSession(deps.db, scope, receipt),
  };
  return {
    handlers, wakeRun,
    renderAdmissionMetrics: () => admission.renderMetrics(interactive.size, stopping),
    async userComputerForRun(scope: UserComputerRun) {
      const intent = await loadExecutionIntent(deps.db, scope);
      return deps.userComputers && intent ? userComputerForRun(deps.userComputers, scope, intent) : undefined;
    },
    async start() {
      const revocations = await deps.listen?.(ACTOR_REVOKED_CHANNEL, (payload) => {
        const { userId, feedOnly } = readActorRevocation(payload);
        if (feedOnly) return;
        deps.abortMessagingForActor?.(userId);
        for (const run of active.values()) if (run.userId === userId) void run.check();
      }).catch(() => undefined);
      const stops = await deps.listen?.(RUN_STOP_CHANNEL, (key) => { void active.get(key)?.check(); });
      const steers = await deps.listen?.(RUN_STEER_CHANNEL, (threadId) => { deps.runs.steer(threadId); });
      const replay = deps.listen && await previews?.receiveRequests(deps.listen, (scope) => deps.runs.latestPreviews(scope)).catch(() => {
        logEvent({ event: "run.preview_subscription_failed" });
      });
      const wakes = await deps.listen?.(INTERACTIVE_RUN_CHANNEL, receiveWake).catch(() => { reportRecoveryFailure(); return undefined; });
      subscription = { async unlisten() { await Promise.all([stops?.unlisten(), steers?.unlisten(), replay?.unlisten(), revocations?.unlisten(), wakes?.unlisten()]); } };
      await recover();
      if (deps.memoryEmbedder) await stageMissingBotMemoryEmbeddings(deps.db, deps.memoryEmbedder);
      await deps.host.start(handlers);
      recoveryTimer = setInterval(() => { void recover().catch(reportRecoveryFailure); }, 5_000);
    },
    async stop(drain = false) {
      stopping = true;
      if (recoveryTimer) clearInterval(recoveryTimer);
      if (drain) {
        try {
          const [host] = await Promise.allSettled([deps.host.stop(), ...interactive.values()]);
          if (host?.status === "rejected") throw host.reason;
        } finally {
          await recovering;
          await subscription?.unlisten();
        }
        return;
      }
      const graceMs = env.runLimits.shutdownGraceMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.all([
          deps.runs.shutdown(graceMs),
          Promise.race([
            Promise.allSettled(interactive.values()),
            new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); }),
          ]),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      try { await deps.host.stop(); }
      finally { await recovering; await subscription?.unlisten(); }
    },
  };
}
