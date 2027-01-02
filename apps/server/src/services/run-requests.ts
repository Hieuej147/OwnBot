import { EventType, type BaseEvent } from "@ag-ui/core";
import { randomUUID } from "node:crypto";
import { RunCursorSchema, RunIdSchema, type AnswerApprovalBody } from "@ownbot/contracts";
import { isSetupMessage, toAgUiMessage } from "@ownbot/core";
import { getActorAccessEpoch, type Db, RunIdTakenError, ThreadBusyError, answerCliApproval, answerCliQuestion, findInterruptKind, getAccessibleBot, getRunForThreadUser, isChannelExecutionThread, loadEventTailSnapshot, maxThreadSeq, requestRunStop, requireMembership, resolveChatAttachments } from "@ownbot/db";
import { storedWireEvent } from "@ownbot/runner/agui/event-log.ts";
import { parseRunInput } from "@ownbot/runner/agui/run-input.ts";
import { admitRun, wakeCommittedInteractiveRun } from "@ownbot/runner/executor/admit-run.ts";
import { resolveThreadForRun } from "@ownbot/runner/executor/thread-for-run.ts";
import { branchTo, eventsBeforeRun, historyBeforeRun, withoutRuns } from "@ownbot/runner/executor/run-history.ts";
import type { RunAttachment, RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createEventTail, type SubscribeRunEvents } from "@ownbot/runner/services/event-tail.ts";

import { submitToAdmit } from "./metrics.ts";

export class RunRequestError extends Error {
  constructor(readonly code: "invalid_json" | "not_found" | "bot_archived" | "unknown_interrupt" | "invalid_after" | "run_not_active" | "run_finished", readonly details: Record<string, unknown> = {}) { super(code); }
}

function parseId(raw: string): string | undefined {
  const parsed = RunIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function prepend(first: BaseEvent[], rest: AsyncIterableIterator<BaseEvent> | null): AsyncIterableIterator<BaseEvent> {
  let index = 0;
  const iterator: AsyncIterableIterator<BaseEvent> = {
    [Symbol.asyncIterator]: () => iterator,
    async next() {
      if (index < first.length) return { done: false, value: first[index++]! };
      return rest ? rest.next() : { done: true, value: undefined };
    },
    async return() { index = first.length; await rest?.return?.(); return { done: true, value: undefined }; },
  };
  return iterator;
}

type RunRequestDependencies = { db: Db } & (
  | { mode: "durable"; listen?: SubscribeRunEvents }
  | {
      mode: "in_process";
      runs: Pick<RunRegistry, "attach" | "stop" | "activeRunId">;
      start(input: Parameters<typeof admitRun>[1]): Promise<void>;
    }
);

export function createRunRequestService(deps: RunRequestDependencies) {
  async function admitInteractive(input: Parameters<typeof admitRun>[1]) {
    if (await admitRun(deps.db, input, { interactive: true })) {
      wakeCommittedInteractiveRun(deps.db, { userId: input.actorId, threadId: input.thread.id, runId: input.runId });
    }
  }
  return {
    async startOnce(bot: NonNullable<Awaited<ReturnType<typeof getAccessibleBot>>>, actorId: string, text: string) {
      const threadId = randomUUID();
      const runId = randomUUID();
      const thread = await resolveThreadForRun(deps.db, { threadId, userId: actorId, botId: bot.id, create: true });
      if (!thread) throw new RunRequestError("not_found");
      const input = { actorId, bot, thread, runId, userMessages: [{ id: randomUUID(), text }], webChat: true };
      if (deps.mode === "durable") await admitInteractive(input);
      else await deps.start(input);
      return { threadId, runId };
    },
    async submit(actorId: string, rawBotId: string, readBody: () => Promise<unknown>, reserve: () => Promise<boolean>) {
      const submittedAt = performance.now();
      const botId = parseId(rawBotId);
      const bot = botId ? await getAccessibleBot(deps.db, { botId, userId: actorId }) : undefined;
      if (!bot) throw new RunRequestError("not_found");
      if (bot.archivedAt) throw new RunRequestError("bot_archived");
      let body: unknown;
      try { body = await readBody(); } catch { throw new RunRequestError("invalid_json"); }
      const parsed = parseRunInput(body);
      if (parsed.artifactIds) {
        if (await isChannelExecutionThread(deps.db, { userId: actorId, threadId: parsed.threadId })) throw new RunRequestError("not_found");
        parsed.userMessages.at(-1)!.attachments = await resolveChatAttachments(deps.db, actorId, bot.id, parsed.artifactIds);
      }
      await reserve();
      const thread = await resolveThreadForRun(deps.db, { threadId: parsed.threadId, userId: actorId, botId: bot.id, create: parsed.resume === null });
      if (!thread) throw new RunRequestError("unknown_interrupt");
      const input = { actorId, bot, thread, runId: parsed.runId, userMessages: parsed.userMessages, resume: parsed.resume,
        webChat: parsed.resume === null, ...(parsed.artifactIds ? { chatUploads: true as const } : {}) };
      const scope = { userId: actorId, threadId: thread.id, runId: parsed.runId };
      // The run id is the request's nonce. A client that lost the response resends the request,
      // and the resend follows the run the first one started, read from the event log.
      const join = async () => {
        if (!await getRunForThreadUser(deps.db, scope)) return undefined;
        const epoch = await getActorAccessEpoch(deps.db, actorId);
        if (epoch === undefined) throw new RunRequestError("not_found");
        return createEventTail({ db: deps.db, ...scope, listen: deps.mode === "durable" ? deps.listen : undefined,
          authorize: async () => await getActorAccessEpoch(deps.db, actorId) === epoch });
      };
      const joined = await join();
      if (joined) return joined;
      try {
        if (deps.mode === "durable") {
          const epoch = await getActorAccessEpoch(deps.db, actorId);
          if (epoch === undefined) throw new RunRequestError("not_found");
          await admitInteractive(input);
          submitToAdmit.observe((performance.now() - submittedAt) / 1000);
          return createEventTail({ db: deps.db, ...scope, listen: deps.listen,
            authorize: async () => await getActorAccessEpoch(deps.db, actorId) === epoch });
        }
        await deps.start(input);
      } catch (error) {
        // Two resends can both miss the lookup. The one that loses the admission follows the winner.
        const winner = error instanceof ThreadBusyError || error instanceof RunIdTakenError ? await join() : undefined;
        if (winner) return winner;
        throw error;
      }
      const attachment = deps.runs.attach(thread.id, actorId);
      if (!attachment) throw new Error(`Run ${parsed.runId} is not playing`);
      return attachment.frames;
    },
    /**
     * Answers a pending item from "Waiting for you". Live questions and approvals receive
     * their answers in the same run. Paused runs resume with every answer the thread is waiting for.
     */
    async answer(actorId: string, interrupt: { id: string; botId: string; threadId: string }, answer: AnswerApprovalBody): Promise<{ threadId: string; runId: string }> {
      const bot = await getAccessibleBot(deps.db, { botId: interrupt.botId, userId: actorId });
      if (!bot) throw new RunRequestError("not_found");
      if (bot.archivedAt) throw new RunRequestError("bot_archived");
      const thread = await resolveThreadForRun(deps.db, { threadId: interrupt.threadId, userId: actorId, botId: bot.id, create: false });
      if (!thread) throw new RunRequestError("unknown_interrupt");
      const scope = { userId: actorId, botId: bot.id, threadId: thread.id, interruptId: interrupt.id };
      const questionAnswer = "answers" in answer || "skipped" in answer || "actionId" in answer;
      if (questionAnswer || (bot.runtimeKind === "cli" && await findInterruptKind(deps.db, scope) === "question")) {
        const runId = questionAnswer ? await answerCliQuestion(deps.db, scope, answer) : null;
        if (!runId) throw new RunRequestError("unknown_interrupt");
        return { threadId: thread.id, runId };
      }
      const live = await answerCliApproval(deps.db, scope, answer);
      if (live === null) throw new RunRequestError("unknown_interrupt");
      if (live !== undefined) return { threadId: thread.id, runId: live };
      if (!("approved" in answer)) throw new RunRequestError("unknown_interrupt");
      const { approved } = answer;
      const runId = crypto.randomUUID();
      const resume = [{
        interruptId: interrupt.id,
        answer: approved ? "approved" as const : "rejected" as const,
        entry: { interruptId: interrupt.id, status: "resolved" as const, payload: { approved } },
      }];
      const input = { actorId, bot, thread, runId, userMessages: [], resume };
      if (deps.mode === "durable") await admitInteractive(input);
      else await deps.start(input);
      return { threadId: thread.id, runId };
    },
    async stop(actorId: string, rawThreadId: string, rawRunId: string) {
      const threadId = parseId(rawThreadId); const runId = parseId(rawRunId);
      const run = threadId && runId ? await getRunForThreadUser(deps.db, { threadId, runId, userId: actorId }) : undefined;
      if (!threadId || !runId || !run) throw new RunRequestError("not_found");
      await requireMembership(deps.db, { threadId, userId: actorId });
      if (deps.mode === "durable") {
        const requested = await requestRunStop(deps.db, { threadId, runId, userId: actorId });
        if (requested === "requested") {
          if (run.directDispatch && run.status === "queued") wakeCommittedInteractiveRun(deps.db, { threadId, runId, userId: actorId });
          return;
        }
        if (requested === undefined) throw new RunRequestError("not_found");
      } else {
        if (deps.runs.stop({ threadId, runId, reason: "stop" }) === "stopping") return;
        if (run.status === "running") throw new RunRequestError("run_not_active");
      }
      throw new RunRequestError("run_finished", { status: run.status });
    },
    async connect(actorId: string, rawThreadId: string, rawAfter: string | undefined, rawRunId: string | undefined,
      reserve: () => Promise<boolean>, resumeFromCursor = false) {
      const threadId = parseId(rawThreadId);
      if (!threadId) throw new RunRequestError("not_found");
      const scope = { threadId, userId: actorId };
      await requireMembership(deps.db, scope);
      let after: number | undefined;
      if (rawAfter !== undefined) {
        const parsed = RunCursorSchema.safeParse(rawAfter);
        if (!parsed.success || parsed.data > await maxThreadSeq(deps.db, scope)) throw new RunRequestError("invalid_after");
        after = parsed.data;
      }
      const runId = rawRunId === undefined ? undefined : parseId(rawRunId);
      if (rawRunId !== undefined && (!runId || !(await getRunForThreadUser(deps.db, { ...scope, runId })))) {
        throw new RunRequestError("not_found");
      }
      if (deps.mode === "durable" || (resumeFromCursor && runId)) {
        const epoch = await getActorAccessEpoch(deps.db, actorId);
        if (epoch === undefined) throw new RunRequestError("not_found");
        if (!await reserve()) return null;
        return createEventTail({ db: deps.db, ...scope, after, runId, resumeFromCursor,
          listen: deps.mode === "durable" ? deps.listen : undefined,
          authorize: async () => await getActorAccessEpoch(deps.db, actorId) === epoch });
      }
      if (!await reserve()) return null;
      const attached: { run: RunAttachment | null } = { run: null };
      const settle = () => { attached.run = deps.runs.attach(threadId, actorId); return attached.run?.runId ?? null; };
      let first: BaseEvent[];
      try {
        if (after === undefined) {
          const history = await historyBeforeRun(deps.db, scope, settle);
          first = [{ type: EventType.MESSAGES_SNAPSHOT, messages: branchTo(history.rows, history.headId).flatMap((row) => isSetupMessage(row) ? [] : toAgUiMessage(row) ?? []) } as BaseEvent];
        } else {
          const stored = await eventsBeforeRun(deps.db, { ...scope, afterSeq: after }, settle);
          first = stored.events.flatMap((row) => storedWireEvent(row) ?? []);
        }
      } catch (error) { await attached.run?.frames.return?.(); throw error; }
      return prepend(first, attached.run?.frames ?? null);
    },
    async history(threadId: string, userId: string, historyScope: "current" | "earlier") {
      if (deps.mode === "in_process") return historyBeforeRun(deps.db, { threadId, userId }, () => deps.runs.activeRunId(threadId, userId), historyScope === "current", historyScope);
      const snapshot = await loadEventTailSnapshot(deps.db, { threadId, userId, includeLastRunFailure: historyScope === "current", historyScope });
      const runId = snapshot.active?.id ?? null;
      const history = withoutRuns(snapshot.rows, snapshot.thread.headMessageId, new Set(runId ? [runId] : []));
      return { ...history, runId, reset: snapshot.reset, lastRunFailure: snapshot.lastRunFailure };
    },
  };
}
export type RunRequestService = ReturnType<typeof createRunRequestService>;
