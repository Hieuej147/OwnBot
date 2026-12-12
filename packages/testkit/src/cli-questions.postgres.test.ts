import { expect, test } from "vitest";
import { and, eq } from "drizzle-orm";
import { createApp } from "@ownbot/server";
import { ApprovalInboxAnswerResponseSchema, ApprovalInboxSchema, backgroundJobKey, ChannelRecordSchema, ChannelTaskSchema, ChannelWaitingSchema, type AnswerQuestionBody, type BackgroundJob, type ConfirmBlock } from "@ownbot/contracts";
import { answerCliQuestion, createBot, createDb, deleteUsersByIds, getRunForThreadUser, insertPolicyRule, jobOutbox, listAuditEvents, listThreadInterrupts, runInterrupts, runs as storedRuns } from "@ownbot/db";
import type { ProviderEvent } from "@ownbot/adapter-kit";
import { createCliRuntime } from "@ownbot/runner/executor/cli-runtime.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { recoverWorkerLeases } from "@ownbot/runner/executor/lease-recovery.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { createEchoRuntime } from "./echo-runtime.ts";
import { asUser, seedActor, sseEvents } from "./harness.ts";

const questions = [{ id: "q1", question: "Which colour?" }, { id: "size", question: "Which size?" }];
const answers = [{ questionId: "q1", answer: "Blue" }, { questionId: "size", answer: "Large" }];
const confirmBlock: ConfirmBlock = {
  type: "confirm", title: "Remove these drafts?", preview: "The selected drafts will be removed.",
  fields: [{ label: "Folder", select: "folder", options: ["Personal", "Shared"] }],
  actions: [{ id: "remove", label: "Remove", style: "danger", confirm: true }],
};

test.skipIf(process.env.VERIFY_DATABASE !== "1").each([
  ["ask_user", "answer"], ["ask_user", "skip"], ["ask_user", "expire"], ["ask_user", "stop"], ["ask_user", "lose lease"],
  ["ask_ui", "answer"], ["ask_ui", "text"], ["ask_ui", "skip"], ["ask_ui", "expire"],
] as const)(
  "a running group CLI interrupt from %s can %s", async (toolName, operation) => {
    const handle = createDb();
    const db = handle.db;
    const userId = await seedActor(db);
    const other = await seedActor(db);
    const runs = new RunRegistry({ db });
    const app = createApp({ db });
    const call = (path: string, method = "GET", body?: unknown, actor = userId) => app.request(path, {
      method, headers: { ...asUser(actor), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const receipt = async (job: BackgroundJob) => {
      const key = backgroundJobKey(job);
      const [row] = await db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, key)));
      if (!row) throw new Error("Missing group job");
      return { userId, key, revision: row.revision };
    };
    const results: unknown[] = [];
    const isConfirm = toolName === "ask_ui";
    const prompt = isConfirm ? { confirmBlock } : { question: questions };
    const body: AnswerQuestionBody = isConfirm ? operation === "text" ? { actionId: "_text", text: "Keep them until Monday." }
      : { actionId: "remove", values: { folder: "Shared" } } : { answers };
    const worker = createRunWorker({
      db, runs, runtime: framesOf(createEchoRuntime()),
      host: { start: async () => {}, stop: async () => {}, completion: Promise.resolve() },
      cliOwner: async (actor) => actor === userId,
      cliRuntime: () => createCliRuntime({
        provider: "claude",
        async start({ tools }) {
          return {
            async *turn(): AsyncGenerator<ProviderEvent> {
              yield { type: "session", sessionId: "question-session" };
              const outcome = await tools.call(toolName, isConfirm ? { block: confirmBlock }
                : { questions: [{ question: questions[0]!.question }, questions[1]] });
              results.push(JSON.parse(outcome.text));
              yield { type: "text", delta: "Group done" };
              yield { type: "done" };
            },
            async answerPermission() {},
            async close() {},
          };
        },
      }),
    });

    try {
      const bot = await createBot(db, { userId, name: "Group CLI", runtimeKind: "cli", provider: "claude" });
      await insertPolicyRule(db, { userId, botId: bot.id, effect: "allow", match: { tools: [toolName] }, label: "Ask for input" });
      const channel = ChannelRecordSchema.parse(await (await call("/api/channels", "POST", { name: "Questions" })).json());
      const unrelated = ChannelRecordSchema.parse(await (await call("/api/channels", "POST", { name: "Another group" })).json());
      const group = `/api/channels/${channel.id}`;
      expect((await call(`${group}/members/${bot.id}`, "PUT")).status).toBe(200);
      const queued = ChannelTaskSchema.parse(await (await call(`${group}/tasks`, "POST", {
        recipientBotId: bot.id, text: "Ask the person", operationId: crypto.randomUUID(),
      })).json());
      const job = { name: "channel.task", payload: { userId, taskId: queued.id } } as const;
      await worker.handlers["channel.task"](job.payload, await receipt(job));
      const task = ChannelTaskSchema.parse(await (await call(`${group}/tasks/${queued.id}`)).json());
      const { executionThreadId: threadId, runId } = task;
      if (!threadId || !runId) throw new Error("Missing group run");
      const run = { name: "run.continue", payload: { userId, threadId, runId } } as const;
      const running = worker.handlers["run.continue"](run.payload, await receipt(run));
      const stop = async () => call(`/api/threads/${threadId}/runs/${runId}/stop`, "POST");
      let interruptId: string | undefined;
      let settled = false;
      try {
        const stream = await call(`/api/threads/${threadId}/events?after=0`);
        for await (const frame of sseEvents(stream)) {
          const event = frame as unknown as { name?: string; value?: { interruptId?: string } };
          if (event.name === "ownbot.cli.question.settled") {
            expect(event.value?.interruptId).toBe(interruptId);
            settled = true;
          }
          if (event.name !== "ownbot.cli.question" || !event.value?.interruptId) continue;
          interruptId = event.value.interruptId;
          expect(results).toEqual([]);
          expect(await listThreadInterrupts(db, { userId, threadId })).toEqual([expect.objectContaining({
            id: interruptId, runId, kind: "question", origin: "ownbot", reason: "input", effectId: null,
            status: "pending", ...prompt, answer: null, toolCallId: expect.any(String), anchorMessageId: expect.any(String),
          })]);
          expect(await getRunForThreadUser(db, { userId, threadId, runId })).toMatchObject({ status: "running" });
          const item = { interruptId, kind: "question", ...prompt, toolName, live: true };
          const inbox = ApprovalInboxSchema.parse(await (await call("/api/approvals/inbox")).json());
          expect(inbox.items).toContainEqual(expect.objectContaining(item));
          const groupWaiting = ChannelWaitingSchema.parse(await (await call(`${group}/waiting`)).json());
          expect(groupWaiting.items).toEqual([expect.objectContaining({ ...item, taskId: task.id })]);
          const otherWaiting = ChannelWaitingSchema.parse(await (await call(`/api/channels/${unrelated.id}/waiting`)).json());
          expect(otherWaiting.items).toEqual([]);
          expect((await call(`${group}/waiting`, "GET", undefined, other)).status).toBe(404);

          const path = `/api/approvals/inbox/${interruptId}/answer`;
          if (operation === "answer" || operation === "text") {
            expect((await call(path, "POST", body, other)).status).toBe(404);
            const invalid = isConfirm ? [
              { approved: true }, { answers }, { actionId: "unknown", values: { folder: "Shared" } },
              { actionId: "remove", values: { folder: "Unknown" } }, { actionId: "remove", values: {} },
            ] : [
              { approved: true }, { doneByPerson: true }, { answers: [answers[0]] },
              { answers: [answers[0], answers[0]] }, { answers: [answers[0], { questionId: "unknown", answer: "Large" }] },
              { actionId: "remove", values: {} },
            ];
            for (const wrong of invalid) {
              const refused = await call(path, "POST", wrong);
              expect(refused.status).toBe(400);
              expect(await refused.json()).toMatchObject({ error: "unknown_interrupt" });
            }
            const blank = await call(path, "POST", { answers: answers.map((entry) => ({ ...entry, answer: "   " })) });
            expect(blank.status).toBe(400);
            expect(await blank.json()).toMatchObject({ error: "invalid_body" });
            const replies = await Promise.all([call(path, "POST", body), call(path, "POST", body)]);
            expect(replies.filter(({ status }) => status === 202)).toHaveLength(1);
            expect(replies.find(({ status }) => status !== 202)?.status).toBeOneOf([400, 404]);
            expect(ApprovalInboxAnswerResponseSchema.parse(await replies.find(({ status }) => status === 202)!.json())).toEqual({ runId, threadId });
            expect(ApprovalInboxSchema.parse(await (await call("/api/approvals/inbox")).json()).items
              .some((entry) => entry.interruptId === interruptId)).toBe(false);
            expect(await answerCliQuestion(db, { userId, botId: bot.id, threadId, interruptId }, body)).toBeNull();
          } else if (operation === "skip") {
            expect((await call(path, "POST", { skipped: true })).status).toBe(202);
          } else if (operation === "expire") {
            await db.update(runInterrupts).set({ expiresAt: new Date(0) }).where(and(eq(runInterrupts.userId, userId), eq(runInterrupts.id, interruptId)));
            expect((await call(path, "POST", body)).status).toBe(404);
            expect(ApprovalInboxSchema.parse(await (await call("/api/approvals/inbox")).json()).items
              .some((entry) => entry.interruptId === interruptId)).toBe(false);
          } else if (operation === "lose lease") {
            await db.update(storedRuns).set({ leaseUntil: new Date(0) }).where(and(eq(storedRuns.threadId, threadId), eq(storedRuns.id, runId)));
            expect(await recoverWorkerLeases(db, userId)).toEqual({ settled: 1, requeued: 0 });
          } else {
            expect((await stop()).status).toBe(202);
          }
        }
      } finally {
        await stop().catch(() => {});
        await running;
      }
      expect(interruptId).toBeDefined();
      const completed = operation !== "stop" && operation !== "lose lease";
      expect(await getRunForThreadUser(db, { userId, threadId, runId })).toMatchObject({
        status: completed ? "completed" : operation === "lose lease" ? "failed" : "cancelled",
      });
      if (completed) expect(settled).toBe(true);
      const answered = operation === "answer" || operation === "text";
      const status = answered || operation === "skip" ? "resolved" : operation === "expire" ? "expired" : "cancelled";
      const storedAnswer = answered ? { status: "answered", ...body } : operation === "skip" ? { status: "skipped" } : null;
      expect(await listThreadInterrupts(db, { userId, threadId })).toEqual([expect.objectContaining({ id: interruptId, status, answer: storedAnswer })]);
      if (answered) {
        expect(results).toEqual([isConfirm ? storedAnswer : {
          status: "answered", answers: answers.map((answer, index) => ({ ...answer, question: questions[index]!.question })),
        }]);
      } else if (completed) {
        expect(results).toEqual([{ status: operation === "skip" ? "skipped" : "expired" }]);
      }
      const audit = await listAuditEvents(db, { userId, run: { threadId, runId }, tool: toolName });
      expect(audit.filter(({ eventType }) => eventType === "question.answered")).toHaveLength(storedAnswer ? 1 : 0);
      expect(JSON.stringify(audit)).not.toMatch(/Blue|Large|Shared|Monday/);
      expect(ChannelWaitingSchema.parse(await (await call(`${group}/waiting`)).json()).items).toEqual([]);
    } finally {
      await runs.drain();
      await deleteUsersByIds(db, [userId, other]);
      await handle.close();
    }
  },
);
