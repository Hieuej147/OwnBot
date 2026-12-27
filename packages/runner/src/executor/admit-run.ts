import { getPersonalGatewaySelection, reopenTaskForReply, verifyOwnerProviderAdmission } from "@ownbot/db";
import { EventType } from "@ag-ui/core";
import { ModelGatewayProviderSchema, ExecutionIntentSchema, shortThreadTitle, type RunScope } from "@ownbot/contracts";
import { type Db, type DbTransaction, type RoutineContext, ThreadBusyError, appendMessages, beginRun, getThreadForUser, inheritMessagingRunOrigin, keepChatAttachments, pendingChatMessageIds, setFirstMessageTitle, storeExecutionIntent } from "@ownbot/db";
import { modelGatewayDeployment } from "./model-gateway.ts";
import { loggedMessageLinked, loggedRunStarted } from "../agui/event-log.ts";
import { argumentsFingerprint } from "../tools/fingerprint.ts";
import type { ExecuteRunInput } from "./run-executor.ts";
import { RunRefusedError } from "./run-errors.ts";
import { getThreadTask, isOrdinaryChatTurn, markTaskReportsAnnounced, nudgeInteractiveRun, pendingTaskNotices, readTaskNoticeResults } from "@ownbot/db";
import { logEvent } from "../logging/logger.ts";
import { taskNoticeContext } from "./task-context.ts";

export function taskReplyIds(input: Pick<ExecuteRunInput, "initiator" | "botMessage" | "userMessages">): string[] {
  if ((input.initiator ?? "person") !== "person" || input.botMessage) return [];
  return input.userMessages.filter((message) => !message.botMessage && !message.setup).map(({ id }) => id);
}

export function executionSnapshot(input: ExecuteRunInput, routine: RoutineContext | null, answers: { resumed: unknown[]; remote: unknown[] }) {
  return ExecutionIntentSchema.parse({
    version: 1,
    bot: {
      id: input.bot.id, instructions: input.bot.instructions, modelId: routine?.modelId ?? input.bot.modelId,
      runtimeKind: input.bot.runtimeKind, runtimeEndpointUrl: input.bot.runtimeEndpointUrl,
      remoteSurfaceEpoch: input.bot.remoteSurfaceEpoch,
      ...(input.bot.runtimeKind === "cli" ? { provider: input.bot.provider } : {}),
      thinkingLevel: input.bot.thinkingLevel, reasoningDisplay: input.bot.reasoningDisplay,
      name: input.bot.name, richUi: input.bot.richUi,
      memberEdited: input.bot.memberEdited,
    },
    initiator: input.initiator ?? "person",
    botMessage: input.botMessage,
    thinkingLevel: routine?.thinkingLevel ?? input.thinkingLevel,
    untrustedPayload: routine?.untrustedPayload ?? input.untrustedPayload,
    compactContext: input.compactContext,
    webChat: input.webChat,
    taskReports: input.taskReports,
    surfaceAction: input.surfaceAction,
    continuesRoutine: routine !== null || input.continuesRoutine === true,
    backgroundWork: input.backgroundWork,
    userMessages: input.userMessages,
    resume: input.resume ?? null,
    resumed: answers.resumed,
    remote: answers.remote,
    admitted: false,
  });
}

/** Admission persists the intent and returns whether the caller should nudge workers after commit. */
export async function admitRun(db: Db | DbTransaction, input: ExecuteRunInput, options?: { interactive?: true; fromChatQueue?: true; fromTaskJob?: true; surfaceActionFingerprint?: string }): Promise<boolean> {
  const scope = { userId: input.actorId, threadId: input.thread.id, runId: input.runId };
  let directDispatch = false;
  const gatewayProvider = ModelGatewayProviderSchema.safeParse(input.bot.provider);
  const deployment = modelGatewayDeployment();
  let personalGatewayRevision: number | undefined;
  const begun = await beginRun(db, {
    ...(input.bot.runtimeKind === "cli" && deployment !== undefined && gatewayProvider.success
      ? { verifyAdmission: async (tx) => {
        const selected = await getPersonalGatewaySelection(tx, { userId: scope.userId, provider: gatewayProvider.data }, deployment);
        if (!selected) return verifyOwnerProviderAdmission(tx, scope.userId, gatewayProvider.data, input.bot.id);
        personalGatewayRevision = selected.revision;
        return selected.ready;
      } }
      : {}),
    ...scope, initiator: input.initiator, botMessage: input.botMessage, resume: input.resume ?? null, fingerprint: argumentsFingerprint,
    taskReplyIds: options?.fromTaskJob ? [] : taskReplyIds(input),
    admission: async (tx, admitted) => {
      const intent = executionSnapshot({ ...input, initiator: admitted.run.initiator, botMessage: admitted.run.botMessage ?? undefined }, admitted.routine, admitted);
      if (deployment !== undefined && personalGatewayRevision !== undefined) {
        intent.bot.personalProvider = { mode: "personal_gateway", deployment, revision: personalGatewayRevision };
      }
      if (!intent.backgroundWork && input.bot.runtimeKind === "cli" && await getThreadTask(tx, scope)) intent.backgroundWork = true;
      if (options?.surfaceActionFingerprint) intent.surfaceActionFingerprint = options.surfaceActionFingerprint;
      if (!options?.fromChatQueue && intent.userMessages.length > 0) {
        const pending = await pendingChatMessageIds(tx, scope);
        intent.userMessages = intent.userMessages.filter(({ id }) => !pending.has(id));
      }
      const thread = await getThreadForUser(tx, scope);
      if (!thread) throw new Error("Admitted thread disappeared");
      // Only the dispatch call provides new bot messages, each under its own sender (a joined reply
      // turn has several). Human messages on resume remain human.
      const attribution = new Map(intent.userMessages.map((message) => {
        const botMessage = message.botMessage ?? input.botMessage;
        return [message.id, { ...(botMessage ? { botMessage } : {}), ...(message.attachments?.length ? { attachments: message.attachments } : {}), ...(message.setup ? { setup: true as const } : {}), ...(message.voice ? { voice: true as const } : {}) }];
      }));
      const text = new Map(intent.userMessages.map((message) => [message.id, message.text]));
      const linked = await appendMessages(tx, {
        ...scope, parentId: thread.headMessageId, createdAt: new Date(),
        messages: intent.userMessages.map(({ id, text }) => ({ id, role: "user", content: { text, ...attribution.get(id) } })),
        events: (inserted) => [
          loggedRunStarted({ type: EventType.RUN_STARTED, threadId: scope.threadId, runId: scope.runId }, {
            threadId: scope.threadId, runId: scope.runId,
            messages: inserted.map(({ id }) => ({ id, role: "user", content: text.get(id)!, ...attribution.get(id) })),
            ...(intent.resume ? { resume: intent.resume.map((answer) => answer.entry) } : {}),
          }),
          ...inserted.map((message) => loggedMessageLinked(scope.runId, message)),
        ],
      });
      // Retain only newly accepted ids, exactly as RUN_STARTED.input does on the legacy path.
      const ids = new Set(linked.inserted.map((message) => message.id));
      if (input.botMessage && ids.size !== input.userMessages.length) throw new Error("Bot dispatch did not insert every message");
      intent.userMessages = intent.userMessages.filter((message) => ids.has(message.id));
      if (intent.webChat && await isOrdinaryChatTurn(tx, scope)) {
        const reports = await pendingTaskNotices(tx, scope);
        if (reports.length) {
          intent.taskReports = { context: taskNoticeContext(await readTaskNoticeResults(tx, scope.userId, reports), false) };
          await markTaskReportsAnnounced(tx, scope, reports.map(({ id }) => id));
        }
      }
      if (input.chatUploads || options?.fromChatQueue) {
        await keepChatAttachments(tx, scope.userId, input.bot.id, intent.userMessages.flatMap(({ attachments }) => attachments ?? []));
      }
      intent.admitted = true;
      // A setup message is never seen, so it never names the chat.
      if (thread.title === null && thread.headMessageId === null && intent.userMessages.length > 0 && !intent.userMessages[0]!.setup) {
        const first = intent.userMessages[0]!;
        const title = shortThreadTitle(first.text) ?? shortThreadTitle(first.attachments?.[0]?.name ?? "");
        if (title !== undefined) await setFirstMessageTitle(tx, { ...scope, title });
      }
      if (!options?.fromTaskJob && !options?.fromChatQueue && taskReplyIds(intent).length) {
        await reopenTaskForReply(tx, scope);
      }
      directDispatch = options?.interactive === true && intent.initiator === "person" &&
        !intent.backgroundWork && !intent.continuesRoutine && admitted.run.taskId === null;
      await storeExecutionIntent(tx, scope, intent, directDispatch);
      await inheritMessagingRunOrigin(tx, scope, [...admitted.resumed.map((call) => call.interruptedRunId), ...admitted.remote.map((call) => call.interruptedRunId)]);
    },
  });
  if (!begun.ok) {
    if (begun.reason === "thread_busy") throw new ThreadBusyError(scope.threadId);
    throw new RunRefusedError(begun.reason);
  }
  return directDispatch;
}

export function wakeCommittedInteractiveRun(db: Db, scope: RunScope): void {
  void nudgeInteractiveRun(db, scope).catch(() => logEvent({ event: "queue.reconcile_failed" }));
}
