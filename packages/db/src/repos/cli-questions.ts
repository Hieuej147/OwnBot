import { lockActorAccess } from "./actor-access.ts";
import { botAccessCondition } from "./host-access.ts";
import { and, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import { ASK_UI_TOOL, ASK_USER_TOOL, confirmAnswer, redactCliOutput, type AnswerQuestionBody, type CliInputPrompt, type CliInputResult, type InterruptQuestionAnswer } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { bots, runInterrupts, runs, threads } from "../schema.ts";
import { insertAuditEvent } from "./audit.ts";
import { insertInterruptInTransaction, settleInterruptInTransaction } from "./interrupts.ts";
import { lockThreadForWrite } from "./threads.ts";

type ThreadScope = { userId: string; botId: string; threadId: string };
type RunScope = ThreadScope & { runId: string };
type QuestionScope = ThreadScope & { interruptId: string };

export async function createCliQuestion(tx: DbTransaction, input: RunScope & CliInputPrompt & {
  toolCallId: string; anchorMessageId: string; originalToolName?: string; expiresAt: Date;
}) {
  await lockThreadForWrite(tx, input);
  const [run] = await tx.select({ id: runs.id }).from(runs).where(and(
    eq(runs.threadId, input.threadId), eq(runs.id, input.runId), eq(runs.status, "running"),
    isNull(runs.stopRequestedAt),
  )).for("update");
  if (!run) throw new Error("CLI run is no longer accepting questions");
  if ("secretPrompt" in input) {
    const [pending] = await tx.select({ id: runInterrupts.id }).from(runInterrupts).where(and(
      eq(runInterrupts.userId, input.userId), eq(runInterrupts.threadId, input.threadId), eq(runInterrupts.runId, input.runId),
      eq(runInterrupts.status, "pending"), isNotNull(runInterrupts.secretPrompt),
    )).limit(1);
    if (pending) throw new Error("A protected request is already pending in this run");
  }
  return insertInterruptInTransaction(tx, { ...input, kind: "question", reason: "input", effectId: null });
}

function questionScope(scope: QuestionScope) {
  return and(eq(runInterrupts.id, scope.interruptId), eq(runInterrupts.kind, "question"),
    eq(runInterrupts.userId, scope.userId), eq(runInterrupts.botId, scope.botId), eq(runInterrupts.threadId, scope.threadId));
}

export async function answerCliQuestion(db: Db, scope: QuestionScope, body: AnswerQuestionBody) {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, scope.userId)) return undefined;
    const [thread] = await tx.select({ id: threads.id }).from(threads).where(and(
      eq(threads.id, scope.threadId), eq(threads.userId, scope.userId), eq(threads.botId, scope.botId), isNull(threads.archivedAt),
    )).for("update");
    if (!thread) return null;
    const [interrupt] = await tx.select({
      runId: runInterrupts.runId, question: runInterrupts.question, confirmBlock: runInterrupts.confirmBlock,
      toolCallId: runInterrupts.toolCallId, originalToolName: runInterrupts.originalToolName, runtimeKind: bots.runtimeKind,
    })
      .from(runInterrupts)
      .innerJoin(bots, and(eq(bots.id, scope.botId), botAccessCondition(scope.userId), isNull(bots.archivedAt)))
      .innerJoin(runs, and(eq(runs.threadId, scope.threadId), eq(runs.id, runInterrupts.runId), eq(runs.status, "running"),
        isNull(runs.stopRequestedAt), or(isNull(runs.leaseOwner), gt(runs.leaseUntil, sql`clock_timestamp()`))))
      .where(and(questionScope(scope), eq(runInterrupts.status, "pending"), gt(runInterrupts.expiresAt, sql`clock_timestamp()`)))
      .for("update", { of: runs });
    if (!interrupt || (!interrupt.question && !interrupt.confirmBlock)) return null;
    let answer: InterruptQuestionAnswer;
    if ("skipped" in body) {
      answer = { status: "skipped" };
    } else if ("actionId" in body) {
      // Execution threads and their interrupts belong to the channel owner. The owner checks
      // above cover every action, including danger and actions that ask for confirmation.
      const confirmed = interrupt.confirmBlock && confirmAnswer(interrupt.confirmBlock, body);
      if (!confirmed) return null;
      answer = confirmed;
    } else {
      const answers = new Map(body.answers.map(({ questionId, answer }) => [questionId, answer]));
      if (!interrupt.question || body.answers.length !== interrupt.question.length || !interrupt.question.every(({ id, options, multiSelect }) => {
        const value = answers.get(id);
        if (!Array.isArray(value)) return value !== undefined;
        // Multi-select permits one custom entry after the selected options.
        return multiSelect && new Set(value).size === value.length && value.slice(0, -1).every((label) =>
          options?.some((option) => option.label.trim() === label));
      })) return null;
      answer = body.answers.some(({ answer }) => answer !== null)
        ? { status: "answered", answers: body.answers } : { status: "skipped" };
    }
    if (interrupt.runtimeKind === "agui_remote") {
      const text = JSON.stringify(answer);
      if (interrupt.question?.some(({ isSecret }) => isSecret) || redactCliOutput(text) !== text) return null;
    }
    const { runId, toolCallId } = interrupt;
    const settled = await settleInterruptInTransaction(tx, { ...scope, to: "resolved", resolvedByRunId: runId, answer });
    if (!settled.ok) return null;
    await insertAuditEvent(tx, {
      userId: scope.userId, botId: scope.botId, threadId: scope.threadId, runId, toolCallId,
      eventType: "question.answered", initiatorKind: "person",
      action: interrupt.originalToolName ?? (interrupt.confirmBlock ? ASK_UI_TOOL : ASK_USER_TOOL), intent: "read",
      target: {}, decision: "observed", decisionSource: "user_request", reason: answer.status, carriedOut: false,
    });
    return runId;
  });
}

export async function cliQuestionAnswer(db: Db, scope: RunScope, interruptId: string): Promise<CliInputResult | undefined> {
  const [row] = await db.select({
    question: runInterrupts.question, answer: runInterrupts.answer, status: runInterrupts.status,
    due: sql<boolean>`${runInterrupts.expiresAt} <= clock_timestamp()`,
  }).from(runInterrupts)
    .where(and(questionScope({ ...scope, interruptId }), eq(runInterrupts.runId, scope.runId)));
  if (row?.status === "pending" && !row.due) return undefined;
  if (row?.answer?.status === "saved" || row?.answer?.status === "skipped" || (row?.answer && "actionId" in row.answer)) return row.answer;
  if (row?.answer && "answers" in row.answer && row.question) {
    return {
      status: "answered",
      answers: row.answer.answers.flatMap(({ questionId, answer }) => answer === null ? [] : [{
        questionId, question: row.question!.find(({ id }) => id === questionId)!.question, answer,
      }]),
    };
  }
  return { status: "expired" };
}
