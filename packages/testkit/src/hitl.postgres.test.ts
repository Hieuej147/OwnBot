import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vitest";
import { verifyEvents } from "@ag-ui/client";
import type { BaseEvent } from "@ag-ui/core";
import { from, lastValueFrom, toArray } from "rxjs";
import { and, eq, sql } from "drizzle-orm";
import { compareInterrupts, compareProjection } from "@ownbot/core";
import {
  type DatabaseHandle,
  createDb,
  deleteUsersByIds,
  externalEffects,
  getBotForUser,
  getRunForThreadUser,
  getThreadForUser,
  insertPolicyRule,
  listAuditEvents,
  listThreadInterrupts,
  loadMessages,
  loadThreadEvents,
  messages,
  runInterrupts,
  runs,
  usageRecords,
} from "@ownbot/db";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { createHistoryAdapter } from "../../../apps/web/src/runtime/history-adapter.js";
import { askBefore, createAgentHarness, getMessages, postRun, readSseEvents, runBody, seedActor, asUser } from "./harness.ts";
import { type ScriptedTurns, type ScriptedStep, scriptTurns } from "../fixtures/scripted-turns.ts";

/**
 * Human in the loop end to end: a run stops on a call the
 * user's ask rule covers (rename_thread), and a new run answers it through RunAgentInput.resume —
 * approved, rejected, cancelled (dropped), late, twice, or not at all. Through the HTTP route, the
 * real executor, the database gateway and the model emulator.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

type RequestBody = { messages: Array<{ role: string; content?: unknown; tool_calls?: Array<{ id: string }>; tool_call_id?: string }> };
type Interrupt = { id: string; toolCallId: string };
type Finished = BaseEvent & { outcome?: { type: string; interrupts?: Interrupt[] } };

const RENAME: ScriptedStep = {
  response: {
    kind: "tool-calls",
    text: ["Tôi sẽ đổi tên."],
    calls: [{ id: "call_rename", name: "rename_thread", arguments: '{"title":"Kế hoạch 🚀"}' }],
  },
};
const answer = (text: string): ScriptedStep => ({ response: { kind: "stream", chunks: [text] } });

describe.skipIf(!enabled)("approvals: interrupt and resume", () => {
  let observer: DatabaseHandle;
  const actors: string[] = [];
  const emulators: ScriptedTurns[] = [];

  beforeAll(() => {
    observer = createDb();
  });

  afterAll(async () => {
    await deleteUsersByIds(observer.db, actors);
    for (const emulator of emulators) await emulator.stop();
    await observer?.close();
  });

  /** A fresh actor with the default policy, a thread id, and a harness on the emulator. */
  async function setup(steps: ScriptedStep[]) {
    const emulator = scriptTurns(steps);
    emulators.push(emulator);
    const harness = createAgentHarness({
      runtime: framesOf(emulator.runtime({ model: "emulator",
        timeoutMs: 5000, })),
    });
    onTestFinished(() => harness.close());
    const userId = await seedActor(harness.db);
    actors.push(userId);
    await askBefore(harness.db, userId, ["rename_thread"]);
    return { emulator, harness, userId, threadId: crypto.randomUUID() };
  }

  type Setup = Awaited<ReturnType<typeof setup>>;

  const verified = (frames: BaseEvent[]) => lastValueFrom(from(frames).pipe(verifyEvents(), toArray()));
  const userMessage = (text: string) => ({ id: crypto.randomUUID(), role: "user", content: text });

  function post(at: Setup, input: { messages?: unknown[]; resume?: unknown[]; runId?: string; threadId?: string; userId?: string }) {
    return postRun(at.harness.app, {
      userId: input.userId ?? at.userId,
      body: runBody({
        threadId: input.threadId ?? at.threadId,
        runId: input.runId,
        messages: input.messages ?? [],
        resume: input.resume,
      }),
    });
  }

  /** Sends a message; the run stops on rename_thread. Returns its run id and interrupt. */
  async function interrupted(at: Setup, text = "Đổi tên cuộc trò chuyện") {
    const response = await post(at, { messages: [userMessage(text)] });
    expect(response.status).toBe(200);
    const frames = await readSseEvents(response);
    const finished = frames.at(-1) as Finished;
    expect(finished.outcome?.type).toBe("interrupt");
    return { runId: (frames[0] as BaseEvent & { runId: string }).runId, interrupts: finished.outcome!.interrupts! };
  }

  const approve = (id: string, approved = true, reason?: string) => ({
    interruptId: id,
    status: "resolved",
    payload: { approved, ...(reason !== undefined ? { reason } : {}) },
  });

  async function resumed(at: Setup, resume: unknown[], messages: unknown[] = []) {
    const runId = crypto.randomUUID();
    const response = await post(at, { resume, messages, runId });
    expect(response.status).toBe(200);
    const frames = await readSseEvents(response);
    expect(await verified(frames)).toHaveLength(frames.length);
    return { runId, frames };
  }

  async function runStatus(threadId: string, runId: string) {
    const [run] = await observer.db.select().from(runs).where(and(eq(runs.threadId, threadId), eq(runs.id, runId)));
    return run?.status;
  }
  const interruptRow = async (id: string) => (await observer.db.select().from(runInterrupts).where(eq(runInterrupts.id, id)))[0]!;
  const effectRow = async (id: string) => (await observer.db.select().from(externalEffects).where(eq(externalEffects.id, id)))[0]!;
  const titleOf = async (at: Setup) => (await getThreadForUser(at.harness.db, { threadId: at.threadId, userId: at.userId }))?.title;
  /** The title of a thread nothing renamed: the server's, from its first message. */
  const UNRENAMED = "Đổi tên cuộc trò chuyện";
  const runCount = async (threadId: string) => (await observer.db.select().from(runs).where(eq(runs.threadId, threadId))).length;
  /** What check-projection reports for the thread: messages and interrupts against the log. */
  const projectionProblems = async (at: Setup) => {
    const scope = { threadId: at.threadId, userId: at.userId };
    const log = await loadThreadEvents(at.harness.db, scope);
    const rows = await loadMessages(at.harness.db, scope);
    return [
      ...compareProjection(log, rows).problems,
      ...compareInterrupts(log, await listThreadInterrupts(at.harness.db, scope), rows),
    ];
  };
  const apiMessages = async (at: Setup) => {
    const response = await getMessages(at.harness.app, { userId: at.userId, threadId: at.threadId });
    expect(response.status).toBe(200);
    return ((await response.json()) as { messages: Array<Record<string, unknown>> }).messages;
  };

  test("approve: the stored call runs once through the gateway, its result goes out on the new run, the model goes on", async () => {
    const at = await setup([RENAME, answer("Đã đổi tên."), answer("never")]);
    const r1 = await interrupted(at);
    const [interrupt] = r1.interrupts;

    const r2 = await resumed(at, [approve(interrupt!.id)]);

    expect(r2.frames.map((frame) => frame.type)).toEqual([
      "RUN_STARTED",
      "TOOL_CALL_RESULT",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "RUN_FINISHED",
    ]);
    expect(r2.frames[1]).toMatchObject({ toolCallId: "call_rename", content: '{"title":"Kế hoạch 🚀"}', role: "tool" });
    expect((r2.frames.at(-1) as Finished).outcome).toEqual({ type: "success" });
    expect(await titleOf(at)).toBe("Kế hoạch 🚀");

    // The model got the call and its result, right after it.
    expect(at.emulator.requests).toHaveLength(2);
    const sent = (at.emulator.requests[1]!.body as RequestBody).messages.filter((message) => message.role !== "system");
    expect(sent.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
    expect(sent[1]!.tool_calls?.map((call) => call.id)).toEqual(["call_rename"]);
    expect(sent[2]).toMatchObject({ tool_call_id: "call_rename" });

    const row = await interruptRow(interrupt!.id);
    expect(row).toMatchObject({ status: "resolved", decision: "approved", resolvedByRunId: r2.runId });
    expect(await effectRow(row.effectId!)).toMatchObject({ status: "completed", executedRunId: r2.runId });
    expect(await runStatus(at.threadId, r1.runId)).toBe("completed");
    expect(await runStatus(at.threadId, r2.runId)).toBe("completed");

    const askRun = await listAuditEvents(at.harness.db, { userId: at.userId, run: { threadId: at.threadId, runId: r1.runId } });
    const ask = askRun.find((event) => event.eventType === "action.decided")!;
    expect(ask).toMatchObject({ decision: "ask", toolCallId: "call_rename" });
    expect(askRun.find((event) => event.eventType === "action.approved")).toMatchObject({
      initiatorKind: "person",
      decision: "allow",
      decisionSource: "approval",
      carriedOut: false,
      decidedEventId: ask.id,
      toolCallId: "call_rename",
      target: { threadId: at.threadId },
    });
    expect(await listAuditEvents(at.harness.db, { userId: at.userId, run: { threadId: at.threadId, runId: r2.runId } })).toEqual([
      expect.objectContaining({
        eventType: "action.decided",
        decision: "allow",
        decisionSource: "approval",
        carriedOut: true,
        toolCallId: "call_rename",
      }),
    ]);

    // The log keeps the answer in RUN_STARTED.input.resume; the client never sees it.
    const log = await loadThreadEvents(at.harness.db, { threadId: at.threadId, userId: at.userId });
    const started = log.find((event) => event.runId === r2.runId && event.type === "RUN_STARTED")!;
    expect(started.payload).toMatchObject({ input: { messages: [], resume: [approve(interrupt!.id)] } });
    expect(r2.frames[0]).not.toHaveProperty("input");
    expect(await projectionProblems(at)).toEqual([]);

    // The same answer again: refused before the stream opens, nothing runs again.
    const replay = await post(at, { resume: [approve(interrupt!.id)] });
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual({ error: "interrupt_resolved" });
    expect(at.emulator.requests).toHaveLength(2);
    expect(await runCount(at.threadId)).toBe(2);
    expect(await effectRow(row.effectId!)).toMatchObject({ status: "completed", executedRunId: r2.runId });
  });

  test("single-user identity is preserved across thread, run, audit, effect, usage and interrupts", async () => {
    const at = await setup([RENAME, { response: { kind: "stream", chunks: ["Done"], usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 } } }]);
    const asked = await interrupted(at);
    const scope = { userId: at.userId, threadId: at.threadId };
    const thread = (await getThreadForUser(at.harness.db, scope))!;
    expect(await getBotForUser(at.harness.db, { userId: at.userId, botId: thread.botId })).toMatchObject({ userId: at.userId });
    expect(thread).toMatchObject({ userId: at.userId, botId: thread.botId });
    const identity = { userId: at.userId, botId: thread.botId, threadId: at.threadId };
    const interrupt = await interruptRow(asked.interrupts[0]!.id);
    expect(interrupt).toMatchObject({ ...identity, runId: asked.runId, status: "pending" });
    expect(await effectRow(interrupt.effectId!)).toMatchObject({ ...identity, runId: asked.runId });
    expect(await getRunForThreadUser(at.harness.db, { ...scope, runId: asked.runId })).toMatchObject({ status: "waiting_input", initiator: "person" });

    const answered = await resumed(at, [approve(interrupt.id)]);
    expect(await interruptRow(interrupt.id)).toMatchObject({ ...identity, status: "resolved", resolvedByRunId: answered.runId });
    expect(await effectRow(interrupt.effectId!)).toMatchObject({ ...identity, runId: asked.runId, executedRunId: answered.runId, status: "completed" });
    for (const runId of [asked.runId, answered.runId]) {
      expect(await getRunForThreadUser(at.harness.db, { ...scope, runId })).toMatchObject({ threadId: at.threadId, status: "completed", initiator: "person" });
      const audit = await listAuditEvents(at.harness.db, { userId: at.userId, run: { threadId: at.threadId, runId } });
      expect(audit.length).toBeGreaterThan(0);
      for (const row of audit) expect(row).toMatchObject({ ...identity, runId, initiatorKind: "person", action: "rename_thread" });
    }
    const usage = await observer.db.select().from(usageRecords).where(and(eq(usageRecords.userId, at.userId), eq(usageRecords.threadId, at.threadId)));
    expect(usage).toHaveLength(2);
    for (const row of usage) expect(row).toMatchObject({ ...identity, source: "llm_call", costUsd: null });
    expect(usage.find((row) => row.runId === answered.runId)).toMatchObject({ inputTokens: 11, outputTokens: 3, usageMissing: false });
  });

  test("a second user cannot see or act on another user's bot, thread, run, audit or approval", async () => {
    const at = await setup([RENAME]);
    const asked = await interrupted(at);
    const other = await seedActor(at.harness.db);
    actors.push(other);
    const thread = (await getThreadForUser(at.harness.db, { userId: at.userId, threadId: at.threadId }))!;
    const interrupt = await interruptRow(asked.interrupts[0]!.id);
    const originalEffect = await effectRow(interrupt.effectId!);
    const originalAudit = await listAuditEvents(at.harness.db, { userId: at.userId });
    const originalUsage = await observer.db.select().from(usageRecords).where(eq(usageRecords.userId, at.userId));
    const hidden = async (response: Response) => {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    };
    for (const id of [thread.botId, crypto.randomUUID(), "invalid"]) {
      await hidden(await at.harness.app.request(`/api/bots/${id}`, { headers: asUser(other) }));
      await hidden(await at.harness.app.request(`/api/bots/${id}`, { method: "PATCH", headers: { ...asUser(other), "content-type": "application/json" }, body: JSON.stringify({ name: "Changed" }) }));
    }
    for (const threadId of [at.threadId, crypto.randomUUID(), "invalid"]) {
      await hidden(await getMessages(at.harness.app, { userId: other, threadId }));
      await hidden(await at.harness.app.request(`/api/threads/${threadId}/events`, { headers: asUser(other) }));
      await hidden(await at.harness.app.request(`/api/threads/${threadId}/runs/${asked.runId}/stop`, { method: "POST", headers: asUser(other) }));
    }
    await hidden(await postRun(at.harness.app, { userId: other, botId: thread.botId, body: runBody({ threadId: at.threadId, messages: [userMessage("Attempt")] }) }));
    await hidden(await post(at, { userId: other, resume: [approve(interrupt.id)] }));
    expect(await getRunForThreadUser(at.harness.db, { userId: other, threadId: at.threadId, runId: asked.runId })).toBeUndefined();
    expect(await listAuditEvents(at.harness.db, { userId: other, run: { threadId: at.threadId, runId: asked.runId } })).toEqual([]);
    expect(await listThreadInterrupts(at.harness.db, { userId: other, threadId: at.threadId })).toEqual([]);
    expect(await interruptRow(interrupt.id)).toEqual(interrupt);
    expect(await effectRow(interrupt.effectId!)).toEqual(originalEffect);
    expect(await listAuditEvents(at.harness.db, { userId: at.userId })).toEqual(originalAudit);
    expect(await observer.db.select().from(usageRecords).where(eq(usageRecords.userId, at.userId))).toEqual(originalUsage);
    expect(await runStatus(at.threadId, asked.runId)).toBe("waiting_input");
    expect(at.emulator.requests).toHaveLength(1);
  });

  test("two answers at once: exactly one wins, the other gets 409, the tool runs once", async () => {
    const at = await setup([RENAME, answer("Xong."), answer("never")]);
    const { interrupts } = await interrupted(at);

    const responses = await Promise.all([0, 1].map(() => post(at, { resume: [approve(interrupts[0]!.id)] })));
    await Promise.all(responses.map((response) => response.text()));

    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const audit = await listAuditEvents(at.harness.db, { userId: at.userId });
    expect(audit.filter((event) => event.eventType === "action.approved")).toHaveLength(1);
    expect(audit.filter((event) => event.eventType === "action.decided" && event.carriedOut)).toHaveLength(1);
    expect(at.emulator.requests).toHaveLength(2);
  });

  test("reject: TOOL_CALL_RESULT rejected (with the reason), RUN_FINISHED success, no model call", async () => {
    const at = await setup([RENAME, answer("never")]);
    const r1 = await interrupted(at);
    const [interrupt] = r1.interrupts;

    const r2 = await resumed(at, [approve(interrupt!.id, false, "Tên này chưa ổn")]);

    expect(r2.frames.map((frame) => frame.type)).toEqual(["RUN_STARTED", "TOOL_CALL_RESULT", "RUN_FINISHED"]);
    expect(r2.frames[1]).toMatchObject({
      toolCallId: "call_rename",
      content: "The user rejected this action. Reason: Tên này chưa ổn",
      metadata: { ownbot: { error: "rejected" } },
    });
    expect(at.emulator.requests).toHaveLength(1);
    expect(await titleOf(at)).toBe(UNRENAMED);
    const row = await interruptRow(interrupt!.id);
    expect(row).toMatchObject({ status: "resolved", decision: "rejected", resolvedByRunId: r2.runId });
    expect((await effectRow(row.effectId!)).status).toBe("denied");
    expect(await runStatus(at.threadId, r1.runId)).toBe("completed");
    const audit = await listAuditEvents(at.harness.db, { userId: at.userId, run: { threadId: at.threadId, runId: r1.runId } });
    const ask = audit.find((event) => event.eventType === "action.decided")!;
    expect(audit.find((event) => event.eventType === "action.rejected")).toMatchObject({
      decision: "deny",
      decisionSource: "approval",
      decidedEventId: ask.id,
      carriedOut: false,
    });
    const rows = await loadMessages(at.harness.db, { threadId: at.threadId, userId: at.userId });
    expect(rows.at(-1)).toMatchObject({
      role: "tool",
      content: { toolCallId: "call_rename", content: "The user rejected this action. Reason: Tên này chưa ổn", error: "rejected" },
    });
    expect(await projectionProblems(at)).toEqual([]);
  });

  test("cancelled without a message: dropped, not rejected — the old run cancelled, no answer row, no model call", async () => {
    const at = await setup([RENAME, answer("never")]);
    const r1 = await interrupted(at);
    const [interrupt] = r1.interrupts;

    const r2 = await resumed(at, [{ interruptId: interrupt!.id, status: "cancelled" }]);

    expect(r2.frames.map((frame) => frame.type)).toEqual(["RUN_STARTED", "TOOL_CALL_RESULT", "RUN_FINISHED"]);
    expect(r2.frames[1]).toMatchObject({
      toolCallId: "call_rename",
      content: "The user cancelled this action.",
      metadata: { ownbot: { error: "cancelled" } },
    });
    expect(at.emulator.requests).toHaveLength(1);
    const row = await interruptRow(interrupt!.id);
    expect(row).toMatchObject({ status: "cancelled", decision: null, resolvedByRunId: r2.runId });
    expect((await effectRow(row.effectId!)).status).toBe("denied");
    expect(await runStatus(at.threadId, r1.runId)).toBe("cancelled");
    const audit = await listAuditEvents(at.harness.db, { userId: at.userId });
    expect(audit.map((event) => event.eventType)).toEqual(["action.decided"]);
    expect(await projectionProblems(at)).toEqual([]);
  });

  test("cancelled with a new message (steerAway): the model answers it once, the call and its result still paired", async () => {
    const at = await setup([RENAME, answer("Được, chuyện là thế này."), answer("never")]);
    const { interrupts } = await interrupted(at);
    const message = userMessage("Thôi, kể chuyện đi");

    const r2 = await resumed(at, [{ interruptId: interrupts[0]!.id, status: "cancelled" }], [message]);

    expect(r2.frames.map((frame) => frame.type)).toEqual([
      "RUN_STARTED",
      "TOOL_CALL_RESULT",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "RUN_FINISHED",
    ]);
    expect(at.emulator.requests).toHaveLength(2);
    const sent = (at.emulator.requests[1]!.body as RequestBody).messages.filter((entry) => entry.role !== "system");
    expect(sent.map((entry) => entry.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(sent[1]!.tool_calls?.map((call) => call.id)).toEqual(["call_rename"]);
    expect(sent[2]).toMatchObject({ tool_call_id: "call_rename", content: "The user cancelled this action." });
    expect(sent[3]!.content).toBe("Thôi, kể chuyện đi");
    expect(await titleOf(at)).toBe(UNRENAMED);
    expect(await projectionProblems(at)).toEqual([]);
  });

  test("a new message while an approval is pending: 409 interrupt_pending before anything is written", async () => {
    const at = await setup([RENAME, answer("never")]);
    await interrupted(at);
    const before = await loadMessages(at.harness.db, { threadId: at.threadId, userId: at.userId });

    const response = await post(at, { messages: [userMessage("Còn đó không?")] });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "interrupt_pending" });
    expect(await loadMessages(at.harness.db, { threadId: at.threadId, userId: at.userId })).toEqual(before);
    expect(await runCount(at.threadId)).toBe(1);
  });

  test("expiry is lazy: a late answer gets 409 interrupt_expired and expires everything; a new message then runs", async () => {
    const at = await setup([RENAME, answer("Chào lại.")]);
    const r1 = await interrupted(at);
    const [interrupt] = r1.interrupts;
    await observer.db
      .update(runInterrupts)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(runInterrupts.id, interrupt!.id));

    const late = await post(at, { resume: [approve(interrupt!.id)] });

    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ error: "interrupt_expired" });
    const row = await interruptRow(interrupt!.id);
    expect(row.status).toBe("expired");
    expect((await effectRow(row.effectId!)).status).toBe("expired");
    expect(await runStatus(at.threadId, r1.runId)).toBe("cancelled");
    expect(await titleOf(at)).toBe(UNRENAMED);

    const next = await post(at, { messages: [userMessage("Chào")] });
    expect(next.status).toBe(200);
    expect((await readSseEvents(next)).at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "success" } });
  });

  test("a new message after the time ran out expires the interrupt and runs; the call without a result stays out of the transcript", async () => {
    const at = await setup([RENAME, answer("Chào.")]);
    const r1 = await interrupted(at);
    await observer.db
      .update(runInterrupts)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(runInterrupts.id, r1.interrupts[0]!.id));

    const response = await post(at, { messages: [userMessage("Chào")] });

    expect(response.status).toBe(200);
    await response.text();
    expect((await interruptRow(r1.interrupts[0]!.id)).status).toBe("expired");
    expect(await runStatus(at.threadId, r1.runId)).toBe("cancelled");
    const sent = (at.emulator.requests[1]!.body as RequestBody).messages.filter((entry) => entry.role !== "system");
    expect(sent).toEqual([
      { role: "user", content: "Đổi tên cuộc trò chuyện" },
      { role: "assistant", content: "Tôi sẽ đổi tên." },
      { role: "user", content: "Chào" },
    ]);
  });

  test("answers that name no pending interrupt of this thread: 400 unknown_interrupt, never revealing another's", async () => {
    const at = await setup([RENAME, answer("never")]);
    await interrupted(at);
    const other = await setup([RENAME, answer("never")]);
    const { interrupts: theirs } = await interrupted(other);

    for (const id of [crypto.randomUUID(), "not-a-uuid", theirs[0]!.id]) {
      const response = await post(at, { resume: [approve(id)] });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "unknown_interrupt" });
    }
    // On a thread that does not exist: 400 too, and the thread is not created.
    const missing = crypto.randomUUID();
    const response = await post(at, { threadId: missing, resume: [approve(theirs[0]!.id)] });
    expect(response.status).toBe(400);
    expect(await getThreadForUser(at.harness.db, { threadId: missing, userId: at.userId })).toBeUndefined();
    // On another user's thread: the usual 404.
    expect((await post(at, { threadId: other.threadId, resume: [approve(theirs[0]!.id)] })).status).toBe(404);
    expect((await interruptRow(theirs[0]!.id)).status).toBe("pending");
  });

  test.each([
    ["no payload", (id: string) => ({ interruptId: id, status: "resolved" })],
    ["edited arguments", (id: string) => ({ interruptId: id, status: "resolved", payload: { approved: true, editedArgs: { title: "x" } } })],
    ["a reason over 500", (id: string) => ({ interruptId: id, status: "resolved", payload: { approved: false, reason: "r".repeat(501) } })],
  ])("an answer with %s: 400, nothing written", async (_label, entry) => {
    const at = await setup([RENAME, answer("never")]);
    const { interrupts } = await interrupted(at);

    const response = await post(at, { resume: [entry(interrupts[0]!.id)] });

    expect(response.status).toBe(400);
    expect((await interruptRow(interrupts[0]!.id)).status).toBe("pending");
    expect(await runCount(at.threadId)).toBe(1);
  });

  test("answers must cover every pending interrupt; together, one approved and one rejected, the model goes on", async () => {
    const at = await setup([
      {
        response: {
          kind: "tool-calls",
          calls: [
            { id: "call_a", name: "rename_thread", arguments: '{"title":"A"}' },
            { id: "call_b", name: "rename_thread", arguments: '{"title":"B"}' },
          ],
        },
      },
      answer("Đã đổi thành A."),
    ]);
    const { interrupts } = await interrupted(at);
    expect(interrupts.map((interrupt) => interrupt.toolCallId)).toEqual(["call_a", "call_b"]);

    const partial = await post(at, { resume: [approve(interrupts[0]!.id)] });
    expect(partial.status).toBe(409);
    expect(await partial.json()).toEqual({ error: "interrupt_pending" });

    const r2 = await resumed(at, [approve(interrupts[0]!.id), approve(interrupts[1]!.id, false)]);

    expect(r2.frames.filter((frame) => frame.type === "TOOL_CALL_RESULT")).toEqual([
      expect.objectContaining({ toolCallId: "call_a", content: '{"title":"A"}' }),
      expect.objectContaining({ toolCallId: "call_b", metadata: { ownbot: { error: "rejected" } } }),
    ]);
    expect(await titleOf(at)).toBe("A");
    expect(at.emulator.requests).toHaveLength(2);
    expect(await projectionProblems(at)).toEqual([]);
  });

  test("a deny rule added after asking wins over the approval: nothing runs, the effect ends denied", async () => {
    const at = await setup([RENAME, answer("Không đổi được.")]);
    const { interrupts } = await interrupted(at);
    await insertPolicyRule(at.harness.db, { userId: at.userId, effect: "deny", match: { tools: ["rename_thread"] } });

    const r2 = await resumed(at, [approve(interrupts[0]!.id)]);

    expect(r2.frames.find((frame) => frame.type === "TOOL_CALL_RESULT")).toMatchObject({
      toolCallId: "call_rename",
      content: "action rename_thread refused: A rule says bots never do this.",
      metadata: { ownbot: { error: "refused" } },
    });
    expect(await titleOf(at)).toBe(UNRENAMED);
    const row = await interruptRow(interrupts[0]!.id);
    expect((await effectRow(row.effectId!)).status).toBe("denied");
    expect(
      await listAuditEvents(at.harness.db, { userId: at.userId, run: { threadId: at.threadId, runId: r2.runId } }),
    ).toEqual([expect.objectContaining({ decision: "deny", decisionSource: "rule", carriedOut: false })]);
  });

  test("stored arguments that changed since the question: 409 interrupt_invalid, nothing runs", async () => {
    const at = await setup([RENAME, answer("never")]);
    const { interrupts } = await interrupted(at);
    const row = await interruptRow(interrupts[0]!.id);
    await observer.db
      .update(messages)
      .set({
        content: {
          text: "Tôi sẽ đổi tên.",
          toolCalls: [{ id: "call_rename", type: "function", function: { name: "rename_thread", arguments: '{"title":"Khác"}' } }],
        },
      })
      .where(and(eq(messages.threadId, at.threadId), eq(messages.id, row.anchorMessageId)));

    const response = await post(at, { resume: [approve(interrupts[0]!.id)] });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "interrupt_invalid" });
    expect((await interruptRow(interrupts[0]!.id)).status).toBe("pending");
    expect((await effectRow(row.effectId!)).status).toBe("intended");
    expect(await titleOf(at)).toBe(UNRENAMED);
  });

  test("the messages API: tool calls on assistant rows, tool rows, and the pending approval on its anchor as it was sent", async () => {
    const at = await setup([RENAME, answer("Đã đổi.")]);
    const r1 = await interrupted(at);
    const [interrupt] = r1.interrupts;
    const finished = await loadThreadEvents(at.harness.db, { threadId: at.threadId, userId: at.userId });
    const sent = (finished.find((event) => event.runId === r1.runId && event.type === "RUN_FINISHED")!.payload as Finished).outcome!
      .interrupts!;

    const waiting = await apiMessages(at);
    expect(waiting.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(waiting[1]).toMatchObject({
      content: "Tôi sẽ đổi tên.",
      toolCalls: [{ id: "call_rename", type: "function", function: { name: "rename_thread", arguments: '{"title":"Kế hoạch 🚀"}' } }],
      interrupts: sent,
    });
    expect(waiting[0]).not.toHaveProperty("interrupts");
    expect(await projectionProblems(at)).toEqual([]);

    await resumed(at, [approve(interrupt!.id)]);
    const answered = await apiMessages(at);
    expect(answered.map((message) => message.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(answered[1]).not.toHaveProperty("interrupts");
    expect(answered[2]).toMatchObject({ toolCallId: "call_rename", content: '{"title":"Kế hoạch 🚀"}', parentId: answered[1]!.id });
    expect(answered[2]).not.toHaveProperty("error");
    expect(answered[3]).toMatchObject({ content: "Đã đổi." });
    expect(answered[3]).not.toHaveProperty("toolCalls");
    expect(await projectionProblems(at)).toEqual([]);
  });

  test("GET /api/bots counts each bot's approvals still waiting, for its owner only", async () => {
    const at = await setup([RENAME]);
    const pendingOf = async (userId: string) => {
      const response = await at.harness.app.request("/api/bots", { headers: { ...asUser(userId) } });
      expect(response.status).toBe(200);
      const { bots } = (await response.json()) as { bots: Array<{ pendingApprovals: number }> };
      return bots.map((bot) => bot.pendingApprovals);
    };
    expect(await pendingOf(at.userId)).toEqual([0]);

    const first = await interrupted(at);
    expect(await pendingOf(at.userId)).toEqual([1]);
    const second = { ...at, threadId: crypto.randomUUID() };
    await interrupted(second, "Đổi tên lần nữa");
    expect(await pendingOf(at.userId)).toEqual([2]);

    // Another user's bots never count them.
    const other = await seedActor(at.harness.db);
    actors.push(other);
    expect(await pendingOf(other)).toEqual([0]);

    // Answered or past its time: no longer waiting.
    await resumed(at, [approve(first.interrupts[0]!.id, false)]);
    expect(await pendingOf(at.userId)).toEqual([1]);
    await observer.db.update(runInterrupts).set({ expiresAt: sql`now() - interval '1 second'` }).where(eq(runInterrupts.threadId, second.threadId));
    expect(await pendingOf(at.userId)).toEqual([0]);
  });

  test("the web history after a reload: Approve/Reject on the waiting call, then its result on the same card", async () => {
    const at = await setup([RENAME, answer("Đã đổi.")]);
    const r1 = await interrupted(at);
    const [interrupt] = r1.interrupts;
    const history = createHistoryAdapter({
      threadId: at.threadId,
      fetch: (input, init) =>
        Promise.resolve(at.harness.app.request(String(input), { ...init, headers: { ...asUser(at.userId) } })),
    });

    const waiting = await history.load();
    expect(waiting.messages.map((item) => [item.message.role, item.parentId === null])).toEqual([
      ["user", true],
      ["assistant", false],
    ]);
    const anchor = waiting.messages[1]!.message;
    expect(anchor.role === "assistant" && anchor.status).toEqual({ type: "requires-action", reason: "interrupt" });
    expect(anchor.metadata.custom).toEqual({ agui: { interrupts: r1.interrupts } });
    expect(anchor.content).toEqual([
      { type: "text", text: "Tôi sẽ đổi tên." },
      {
        type: "tool-call",
        toolCallId: "call_rename",
        toolName: "rename_thread",
        args: { title: "Kế hoạch 🚀" },
        argsText: '{"title":"Kế hoạch 🚀"}',
        approval: { id: interrupt!.id, prompt: "Allow the assistant to run rename_thread?" },
      },
    ]);

    await resumed(at, [approve(interrupt!.id)]);
    const answered = await history.load();
    expect(answered.messages.map((item) => item.message.role)).toEqual(["user", "assistant", "assistant"]);
    expect(answered.messages[2]!.parentId).toBe(anchor.id);
    expect(answered.headId).toBe(answered.messages[2]!.message.id);
    const card = answered.messages[1]!.message;
    expect(card.role === "assistant" && card.status).toEqual({ type: "complete", reason: "unknown" });
    expect(card.content[1]).toMatchObject({ toolCallId: "call_rename", result: { title: "Kế hoạch 🚀" } });
    expect(card.content[1]).not.toHaveProperty("approval");
    expect(card.content[1]).not.toHaveProperty("isError");
  });

  test("the messages API: a rejected call's tool row has its error; an expired approval is no longer served (and not expired by the read)", async () => {
    const rejected = await setup([RENAME]);
    const { interrupts } = await interrupted(rejected);
    await resumed(rejected, [approve(interrupts[0]!.id, false)]);
    expect((await apiMessages(rejected)).at(-1)).toMatchObject({ role: "tool", toolCallId: "call_rename", error: "rejected" });

    const late = await setup([RENAME]);
    const { interrupts: lateInterrupts } = await interrupted(late);
    await observer.db
      .update(runInterrupts)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(runInterrupts.id, lateInterrupts[0]!.id));
    const served = (await apiMessages(late))[1];
    expect(served).not.toHaveProperty("interrupts");
    // It is served as expired instead, so a reloaded card reads Expired rather than "did not run".
    expect(served).toMatchObject({ expiredInterrupts: [{ id: lateInterrupts[0]!.id, toolCallId: "call_rename" }] });
    expect((await interruptRow(lateInterrupts[0]!.id)).status).toBe("pending");

    // Settled as expired (a late answer does it), it is served the same way.
    const lateAnswer = await post(late, { resume: [approve(lateInterrupts[0]!.id)] });
    expect(lateAnswer.status).toBe(409);
    expect((await interruptRow(lateInterrupts[0]!.id)).status).toBe("expired");
    expect((await apiMessages(late))[1]).toMatchObject({
      expiredInterrupts: [{ id: lateInterrupts[0]!.id, toolCallId: "call_rename" }],
    });

    // A pending approval not yet due, and a rejected one, are not served as expired.
    expect((await apiMessages(rejected)).some((message) => "expiredInterrupts" in message)).toBe(false);
    const waiting = await setup([RENAME]);
    await interrupted(waiting);
    const waitingMessages = await apiMessages(waiting);
    expect(waitingMessages[1]).toHaveProperty("interrupts");
    expect(waitingMessages[1]).not.toHaveProperty("expiredInterrupts");
  });
});
