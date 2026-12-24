import { userComputerForRun, type UserComputerGateway } from "./user-computer-gateway.ts";
import { ATTACHMENTS_MAX_COUNT, usesUserComputerScreenControl, type Attachment, type UserComputerRun } from "@ownbot/contracts";
import { COMPUTER_SESSION_POLICY, computerTurnLane } from "@ownbot/contracts";
import { eligibleUserComputerRun, isDirectUserComputerGroupTurn, listUserComputers, dispatchTaskContinuation, dispatchTaskNotice, dispatchTaskStart } from "@ownbot/db";
import type { BackgroundJobHandlers, JobWorkerHost, SecretStore } from "@ownbot/adapter-kit";
import type { MemoryEmbedder } from "@ownbot/adapters";
import { discardEndedRunMemoryChanges, recoverRoutine, deferEarlyRoutineWakeup, dispatchBotDelivery, dispatchChatQueue, dispatchChannelTask, expireTeachSession, postChannelTaskResult, relayBotReply, offerDueSchedule, recordCoalescedBatch, RUN_STEER_CHANNEL, ThreadBusyError } from "@ownbot/db";
import { nextRoutineRun, ROUTINE_MIN_INTERVAL_MS } from "./schedule-timing.ts";
import { ACTOR_REVOKED_CHANNEL, hasActiveBotAccess, hasSharedCliAccess, getHostOwnerId, getThreadForUser, heartbeatRunLease, readRunLease, claimRunLease, loadExecutionIntent, markRoutineExecutionStarted, retireBackgroundJob, settleQueuedRunStop, stageMissingBotMemoryEmbeddings, withCompletedRunFence, insertUsageRecord, setGeneratedTitle } from "@ownbot/db";
import { env } from "../env.ts";
import { startClaimedRun, type RunExecutorDeps } from "../executor/run-executor.ts";
import { admitRun } from "../executor/admit-run.ts";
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

export function createRunWorker(deps: RunExecutorDeps & { runs: RunRegistry; host: JobWorkerHost; listen?: SubscribeRunEvents; owner?: string; shortCall?: ProviderShortCall; messagingDeliver?: BackgroundJobHandlers["messaging.deliver"]; abortMessagingForActor?: (userId: string) => void; memoryEmbedder?: MemoryEmbedder; userComputers?: UserComputerGateway; remoteSecrets?: Pick<SecretStore, "load"> }) {
  const owner = deps.owner ?? crypto.randomUUID();
  const leaseMs = 30_000;
  let backgroundComputers = 0;
  const active = new Map<string, { userId: string; check(): Promise<void> }>();
  const previews = deps.listen ? createRunPreviewPublisher(deps.db) : undefined;
  let subscription: { unlisten(): Promise<void> } | undefined;
  let recoveryTimer: ReturnType<typeof setInterval> | undefined;
  let recovering: Promise<unknown> | undefined;
  // Recovery settles runs without finishRun; their held memory changes are dropped after it.
  const recover = () => recovering ??= recoverWorkerLeases(deps.db).then(() => discardEndedRunMemoryChanges(deps.db)).finally(() => { recovering = undefined; });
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
    "run.continue": async (scope, receipt) => {
      const queuedIntent = deps.cliSandbox ? await loadExecutionIntent(deps.db, scope) : undefined;
      const mayWait = queuedIntent?.bot.runtimeKind === "cli" &&
        COMPUTER_SESSION_POLICY[computerTurnLane(queuedIntent)].waitMs === Infinity;
      // The worker host supplies one additional slot when computers are enabled.
      // Keep it available by reoffering excess background work before claiming its run lease.
      const deferForComputer = mayWait && backgroundComputers >= env.routines.maxConcurrent;
      const reserved = mayWait && !deferForComputer;
      if (reserved) backgroundComputers += 1;
      try {
        const renewInterval = leaseMs / 3;
        let renewAt = performance.now() + renewInterval;
        const lease = await claimRunLease(deps.db, { ...scope, owner, durationMs: leaseMs, receipt, maxConcurrent: env.routines.maxConcurrent, deferForComputer });
        if (lease === "busy") return;
        if (lease === "stopping") {
          if (await settleQueuedRunStop(deps.db, scope, receipt)) await retireBackgroundJob(deps.db, receipt);
          return;
        }
        if (!lease || lease === "finished") { await retireBackgroundJob(deps.db, receipt); return; }
        const intent = queuedIntent ?? await loadExecutionIntent(deps.db, scope);
        const thread = await getThreadForUser(deps.db, scope);
        if (!intent || !thread) throw new Error("Claimed execution intent is missing");
        await markRoutineExecutionStarted(deps.db, lease);
        let checking: Promise<void> | undefined;
        const check = () => checking ??= (async () => {
          try {
            const now = performance.now();
            const renew = now >= renewAt;
            const state = renew ? await heartbeatRunLease(deps.db, lease, leaseMs) : await readRunLease(deps.db, lease);
            if (renew) renewAt = now + renewInterval;
            const access = state && await hasActiveBotAccess(deps.db, { ...scope, botId: thread.botId });
            const hostOwner = access && intent.bot.provider ? await getHostOwnerId(deps.db) : undefined;
            const sharedCli = !hostOwner || hostOwner === scope.userId || await hasSharedCliAccess(deps.db, { ...scope, botId: thread.botId });
            if (!state || state.stopRequested || !access || !sharedCli) deps.runs.stop({ ...scope, reason: state ? "stop" : "shutdown" });
          } catch {
            // An uncertain heartbeat never grants permission to keep calling providers.
            deps.runs.stop({ ...scope, reason: "shutdown" });
          }
        })().finally(() => { checking = undefined; });
        const key = `${scope.threadId}:${scope.runId}`;
        active.set(key, { userId: scope.userId, check });
        const timer = setInterval(() => { void check(); }, 500);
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
          await startClaimedRun({
            ...deps, lease, titleThread, userComputer, semanticMemoryEnabled: deps.memoryEmbedder !== undefined,
            ...(previews ? { publishPreview: previews.publish } : {}),
            eventPipeline: { checkpointMs: 25, batchMaxBytes: 65_536, batchMaxFrames: 512, ...deps.eventPipeline },
          }, {
            actorId: scope.userId, thread, runId: scope.runId, bot: intent.bot, userMessages: intent.userMessages,
            initiator: intent.initiator, botMessage: intent.botMessage, thinkingLevel: intent.thinkingLevel, untrustedPayload: intent.untrustedPayload,
            continuesRoutine: intent.continuesRoutine, backgroundWork: intent.backgroundWork, admitted: intent.admitted, resume: intent.resume,
            compactContext: intent.compactContext, webChat: intent.webChat,
            taskReports: intent.taskReports,
            vaultResult: intent.vaultResult,
            surfaceAction: intent.surfaceAction,
          }, intent.resumed, intent.remote);
        } finally {
          clearInterval(timer); active.delete(key);
          if (screenComputerId && deps.userComputers) {
            try {
              for await (const _ of deps.userComputers.request(computerScope, screenComputerId, { type: "screen.end" }, AbortSignal.timeout(5_000))) {
                // Drain the desktop cleanup response.
              }
            } catch { /* The API also monitors run eligibility. */ }
          }
          await checking;
        }
        await retireBackgroundJob(deps.db, receipt);
      } finally {
        if (reserved) backgroundComputers -= 1;
      }
    },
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
    "chat.queue": (scope, receipt) => dispatchChatQueue(deps.db, scope, receipt, async (tx, { bot, thread, messages }) => {
      const runId = crypto.randomUUID();
      try {
        await admitRun(tx, { actorId: scope.userId, bot, thread, runId, userMessages: messages, webChat: true }, { fromChatQueue: true });
        return runId;
      } catch (error) {
        if (error instanceof ThreadBusyError || error instanceof RunRefusedError) return undefined;
        throw error;
      }
    }),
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
    handlers,
    async userComputerForRun(scope: UserComputerRun) {
      const intent = await loadExecutionIntent(deps.db, scope);
      return deps.userComputers && intent ? userComputerForRun(deps.userComputers, scope, intent) : undefined;
    },
    async start() {
      const revocations = await deps.listen?.(ACTOR_REVOKED_CHANNEL, (userId) => {
        deps.abortMessagingForActor?.(userId);
        for (const run of active.values()) if (run.userId === userId) void run.check();
      }).catch(() => undefined);
      const stops = await deps.listen?.("ownbot_stop", (key) => { void active.get(key)?.check(); });
      const steers = await deps.listen?.(RUN_STEER_CHANNEL, (threadId) => { deps.runs.steer(threadId); });
      const replay = deps.listen && await previews?.receiveRequests(deps.listen, (scope) => deps.runs.latestPreviews(scope)).catch(() => {
        logEvent({ event: "run.preview_subscription_failed" });
      });
      subscription = { async unlisten() { await Promise.all([stops?.unlisten(), steers?.unlisten(), replay?.unlisten(), revocations?.unlisten()]); } };
      await recover();
      if (deps.memoryEmbedder) await stageMissingBotMemoryEmbeddings(deps.db, deps.memoryEmbedder);
      await deps.host.start(handlers);
      recoveryTimer = setInterval(() => { void recover().catch(() => logEvent({ event: "queue.reconcile_failed" })); }, 5000);
    },
    async stop() {
      if (recoveryTimer) clearInterval(recoveryTimer);
      await deps.runs.shutdown(env.runLimits.shutdownGraceMs);
      try { await deps.host.stop(); }
      finally { await recovering; await subscription?.unlisten(); }
    },
  };
}
