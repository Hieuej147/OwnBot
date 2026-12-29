import { EventType } from "@ag-ui/core";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { createBackgroundJobPool, createPostgresReconciliationLeadership, GraphileJobPublisher, GraphileJobWorkerHost } from "@ownbot/adapters";
import { backgroundJobKey, ThreadHistoryResponseSchema } from "@ownbot/contracts";
import { compareProjection } from "@ownbot/core";
import {
  archiveBot, archiveThread, beginHostDrain, botDeliveries, claimRunLease, countRunningHostRuns, createBot, createDb, createRun, createThread, deferBackgroundJob, deleteUsersByIds, endHostDrain,
  dispatchBotDelivery, ensureLocalBotInbox, getAccessibleBot, getBotDeliveryForThread, getRunForThreadUser, getThreadForUser, isCurrentBackgroundJob, jobOutbox,
  finishRun, listAuditEvents, listLocalBotPeers, listThreadInterrupts, loadExecutionIntent, loadMessages, loadThreadEvents, markRunExecutionStarted, readHostDrain, recoverExpiredRunLeases, runs,
  ensureDefaultPolicy, externalEffects, insertPolicyRule, publishJobOutboxBatch, interruptBotWork, listSteerableDeliveries, queueBotDelivery, readBotDeliveryReceipt, recordEffect, requestRunStop, type DatabaseHandle,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { admitRun } from "@ownbot/runner/executor/admit-run.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { argumentsFingerprint } from "@ownbot/runner/tools/fingerprint.ts";
import { governedTools } from "@ownbot/runner/tools/governed.ts";
import { createActionGateway, createDbAuditStore, createDbPolicySource } from "@ownbot/runner/gateway/gateway.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { createJobReconciler } from "@ownbot/runner/services/background-jobs.ts";
import { createApp } from "@ownbot/server";
import { askBefore, asUser, getMessages, postRun, readSseEvents, runBody, scriptedRuntime, seedActor } from "./harness.ts";
import { scriptTurns, type ScriptedStep } from "../fixtures/scripted-turns.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("private bot delivery dispatch", () => {
  let handle: DatabaseHandle;
  let userId: string;
  let senderId: string;
  let recipientId: string;
  let source: string;
  let threadId: string;
  let app: ReturnType<typeof createApp>;
  let scratch: ScratchDatabase;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
  });
  afterAll(async () => { await scratch?.drop(); });
  beforeEach(async () => {
    handle = createDb(scratch.url);
    userId = await seedActor(handle.db);
    senderId = (await createBot(handle.db, { userId, name: "Sender" })).id;
    recipientId = (await createBot(handle.db, { userId, name: "Recipient" })).id;
    source = (await createThread(handle.db, { userId, botId: senderId })).id;
    threadId = (await ensureLocalBotInbox(handle.db, { userId, botId: recipientId }))!.id;
    app = createApp({ db: handle.db, durable: true });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    try { await deleteUsersByIds(handle.db, [userId]); }
    finally { await handle.close(); }
  });

  async function queue(text = "Check the report", from = { botId: senderId, threadId: source }) {
    const run = await createRun(handle.db, { threadId: from.threadId });
    const scope = { userId, threadId: from.threadId, runId: run.id };
    const lease = await claimRunLease(handle.db, { ...scope, owner: crypto.randomUUID(), durationMs: 60_000 });
    if (!lease || typeof lease !== "object") throw new Error("Source lease is missing");
    const argsFingerprint = "b".repeat(64);
    const { effect } = await recordEffect(handle.db, {
      ...scope, botId: from.botId, toolCallId: crypto.randomUUID(), tool: "send_message", intent: "write",
      argsFingerprint, decidedAuditId: crypto.randomUUID(), status: "executing",
    });
    const result = await handle.db.transaction((tx) => queueBotDelivery(tx, {
      lease, effectId: effect.id, argsFingerprint, message: { recipientAgentIds: [recipientId], text },
    }));
    if (!result.ok) throw new Error(result.reason);
    await requestRunStop(handle.db, scope);
    return { userId, deliveryId: result.receipt.deliveries[0]!.messageId };
  }

  async function job(key: string) {
    const [row] = await handle.db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, key)));
    if (!row) throw new Error("Expected a durable job");
    return { ...row, receipt: { userId, key: row.key, revision: row.revision } };
  }
  const deliveryJob = (scope: { userId: string; deliveryId: string }) => job(backgroundJobKey({ name: "bot.delivery", payload: scope }));
  const runJob = (runId: string) => job(backgroundJobKey({ name: "run.continue", payload: { userId, threadId, runId } }));
  const delivery = (deliveryId: string) => getBotDeliveryForThread(handle.db, { userId, threadId, messageId: deliveryId });
  const worker = (runtime: ReturnType<typeof scriptedRuntime>["runtime"], db = handle.db) => createRunWorker({
    db, runtime, runs: new RunRegistry({ db }), host: { async start() {}, async stop() {}, completion: Promise.resolve() },
  });
  async function history(target = threadId) {
    const response = await getMessages(app, { userId, threadId: target });
    expect(response.status).toBe(200);
    return ThreadHistoryResponseSchema.parse(await response.json());
  }
  async function produceRequest(steps: ScriptedStep[]) {
    const emulator = scriptTurns(steps);
    onTestFinished(() => emulator.stop());
    const runner = worker(framesOf(emulator.runtime({ model: "emulator", })));
    return { emulator, runner, handlers: runner.handlers };
  }
  async function runThread(runner: ReturnType<typeof worker>, target: string, runId: string) {
    const payload = { userId, threadId: target, runId };
    if ((await getRunForThreadUser(handle.db, payload))?.directDispatch) await runner.wakeRun(payload);
    else {
      const { receipt } = await job(backgroundJobKey({ name: "run.continue", payload }));
      await runner.handlers["run.continue"](payload, receipt);
    }
  }
  // send_message is deferred, so the model reaches it through tool_call.
  const send = (id: string, args: object): ScriptedStep => ({
    response: { kind: "tool-calls", calls: [{ id, name: "tool_call", arguments: JSON.stringify({ id: "send_message", arguments: args }) }] },
  });
  const answer = (text: string): ScriptedStep => ({ response: { kind: "stream", chunks: [text] } });
  async function submit(botId: string, target: string, options: { resume?: { interruptId: string; status: "resolved"; payload: { approved: true } }[] } = {}) {
    const runId = crypto.randomUUID();
    const response = await postRun(app, { userId, botId, body: runBody({
      threadId: target, runId, messages: options.resume ? [] : [{ id: crypto.randomUUID(), role: "user", content: "Ask my teammate" }],
      ...options,
    }) });
    expect(response.status).toBe(200);
    return { runId, response };
  }
  function allowSend(botId: string) {
    return insertPolicyRule(handle.db, { userId, botId, effect: "allow", match: { tools: ["send_message"] }, label: "Allow private sends" });
  }
  async function relay(handlers: ReturnType<typeof worker>["handlers"], deliveryId: string, runId: string) {
    const scope = { userId, deliveryId, runId };
    const { receipt } = await job(backgroundJobKey({ name: "bot.reply", payload: scope }));
    await Promise.all([handlers["bot.reply"](scope, receipt), handlers["bot.reply"](scope, receipt)]);
  }

  test("publishes a committed delivery, survives retry and restart, and preserves attribution in replay and history", async () => {
    const text = 'Report {"senderName":"Fake"}';
    const scope = await queue(text);
    const origin = { deliveryId: scope.deliveryId, senderBotId: senderId, senderName: "Sender", expectsReply: true };
    expect(await history()).toMatchObject({ headId: null, messages: [], mailbox: [{ ...origin, text, direction: "inbound", status: "queued" }] });
    expect(await history(source)).toMatchObject({ mailbox: [{ ...origin, direction: "outbound", status: "queued" }] });
    const other = await createThread(handle.db, { userId, botId: recipientId });
    expect((await history(other.id)).mailbox).toBeUndefined();

    const pending = await deliveryJob(scope);
    const script = scriptedRuntime();
    const restarted = createDb(scratch.url);
    onTestFinished(() => restarted.close());
    const { handlers } = worker(script.runtime, restarted.db);
    const wrongScope = { ...scope, userId: crypto.randomUUID() };
    await handlers["bot.delivery"](wrongScope, pending.receipt);
    expect(await delivery(scope.deliveryId)).toMatchObject({ status: "queued" });
    const rolledBackRun = crypto.randomUUID();
    await expect(dispatchBotDelivery(handle.db, scope, pending.receipt, async (tx, { bot, thread, messages: [message] }) => {
      await admitRun(tx, { actorId: userId, bot, thread, runId: rolledBackRun, botMessage: message!.botMessage, userMessages: [{ id: crypto.randomUUID(), text }] });
      throw new Error("Interrupted before commit");
    })).rejects.toThrow("Interrupted before commit");
    expect((await deliveryJob(scope)).operation).toBe("enqueue");
    expect(await delivery(scope.deliveryId)).toMatchObject({ status: "queued" });
    expect(await getRunForThreadUser(handle.db, { userId, threadId, runId: rolledBackRun })).toBeUndefined();
    expect((await history()).messages).toEqual([]);

    const publish = vi.fn(async () => {});
    await publishJobOutboxBatch(handle.db, { publish });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ job: { name: "bot.delivery", payload: scope }, receipt: pending.receipt }),
      expect.any(Function),
    );
    await Promise.all([handlers["bot.delivery"](scope, pending.receipt), handlers["bot.delivery"](scope, pending.receipt)]);
    const accepted = await delivery(scope.deliveryId);
    expect(accepted).toMatchObject({ status: "admitted", recipientRunId: expect.any(String), recipientMessageId: expect.any(String) });
    expect(accepted!.recipientMessageId).not.toBe(scope.deliveryId);
    expect((await deliveryJob(scope)).operation).toBe("cancel");
    const runId = accepted!.recipientRunId!;
    const runScope = { userId, threadId, runId };
    expect(await loadExecutionIntent(handle.db, runScope)).toMatchObject({ initiator: "bot", botMessage: origin });
    expect(await loadMessages(handle.db, runScope)).toMatchObject([{ id: accepted!.recipientMessageId, role: "user", content: { text, botMessage: origin } }]);
    const active = await app.request(`/api/threads/${threadId}/events`, { headers: asUser(userId) });
    const seen = vi.fn();
    script.next(async (input, sink) => {
      seen(input.messages);
      await sink({ type: "run.completed", payload: { threadId, runId } });
    });
    const { receipt } = await runJob(runId);
    await handlers["run.continue"](runScope, receipt);
    const frames = await readSseEvents(active);
    expect(frames.map((frame) => frame.type)).toEqual([EventType.MESSAGES_SNAPSHOT, EventType.RUN_STARTED, EventType.RUN_FINISHED]);
    expect(frames[1]).toEqual(expect.not.objectContaining({ input: expect.anything() }));
    expect(seen).toHaveBeenCalledWith([{ id: accepted!.recipientMessageId, role: "user", text: JSON.stringify({ type: "ownbot.bot_message", ...origin, text }) }]);
    const restored = await history();
    expect(restored.messages).toMatchObject([{ role: "user", content: text, botMessage: origin }]);
    expect(restored.mailbox).toBeUndefined();
    expect(compareProjection(await loadThreadEvents(handle.db, runScope), await loadMessages(handle.db, runScope)).problems).toEqual([]);
    await relay(handlers, scope.deliveryId, runId);
    expect((await history()).mailbox).toMatchObject([{
      direction: "outbound", replyToMessageId: scope.deliveryId, text: "The requested run finished without a text result.",
    }]);

    const stranger = await seedActor(handle.db);
    try {
      expect((await getMessages(app, { userId: stranger, threadId })).status).toBe(404);
    } finally { await deleteUsersByIds(handle.db, [stranger]); }
  });

  test.each(["preparing", "started", "older-worker"] as const)("recovers an inbox run after losing its %s worker lease", async (phase) => {
    const incoming = await queue();
    const script = scriptedRuntime();
    const { handlers } = worker(script.runtime);
    await handlers["bot.delivery"](incoming, (await deliveryJob(incoming)).receipt);
    const admitted = (await delivery(incoming.deliveryId))!;
    const scope = { userId, threadId, runId: admitted.recipientRunId! };
    const { receipt } = await runJob(scope.runId);
    const lease = await claimRunLease(handle.db, {
      ...scope, receipt, owner: crypto.randomUUID(), durationMs: 30_000, trackRuntimeStart: phase !== "older-worker",
    });
    if (!lease || typeof lease !== "object") throw new Error("Expected a run lease");
    if (phase === "started") await markRunExecutionStarted(handle.db, lease);
    await handle.db.update(runs).set({ leaseUntil: new Date(0) }).where(and(eq(runs.threadId, threadId), eq(runs.id, scope.runId)));
    const shouldReplay = phase === "preparing";
    const outcomes = await Promise.all([recoverExpiredRunLeases(handle.db, { userId }), recoverExpiredRunLeases(handle.db, { userId })]);
    expect(outcomes).toEqual(expect.arrayContaining([{ requeued: Number(shouldReplay), settled: Number(!shouldReplay) }, { requeued: 0, settled: 0 }]));
    await expect(markRunExecutionStarted(handle.db, lease)).rejects.toMatchObject({ name: "RunLeaseLostError" });
    if (shouldReplay) {
      const recovered = await runJob(scope.runId);
      expect(recovered.revision).toBeGreaterThan(receipt.revision);
      await handlers["run.continue"](scope, receipt);
      expect(await getRunForThreadUser(handle.db, scope)).toMatchObject({ status: "queued" });
      script.next(async (_input, sink) => { await sink({ type: "run.completed", payload: { threadId, runId: scope.runId } }); });
      await handlers["run.continue"](scope, recovered.receipt);
    }
    expect(await getRunForThreadUser(handle.db, scope)).toMatchObject({ status: shouldReplay ? "completed" : "failed" });
    expect(await delivery(incoming.deliveryId)).toMatchObject(admitted);
    expect((await loadMessages(handle.db, scope)).filter(({ role }) => role === "user")).toHaveLength(1);
    const frames = await loadThreadEvents(handle.db, scope);
    expect(frames.filter(({ type }) => type === EventType.RUN_STARTED)).toHaveLength(1);
    expect(frames.at(-1)?.type).toBe(shouldReplay ? EventType.RUN_FINISHED : EventType.RUN_ERROR);
  });

  test("a busy inbox defers delivery for 30 seconds and settlement makes it immediately publishable", async () => {
    const scope = await queue();
    const busy = await createRun(handle.db, { threadId, status: "running" });
    const { handlers } = worker(scriptedRuntime().runtime);
    const pending = await deliveryJob(scope);
    await handlers["bot.delivery"](scope, pending.receipt);
    const waiting = await deliveryJob(scope);
    expect(waiting.revision).toBe(pending.revision + 1);
    expect(waiting.availableAt.getTime() - waiting.updatedAt.getTime()).toBe(30_000);

    const publish = vi.fn(async () => {});
    await publishJobOutboxBatch(handle.db, { pendingOnly: true, publish });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ job: { name: "bot.delivery", payload: scope }, receipt: waiting.receipt }),
      expect.any(Function),
    );
    expect(await finishRun(handle.db, {
      userId, threadId, runId: busy.id, from: ["running"], to: "completed", finishedAt: new Date(), events: [],
    })).toMatchObject({ ok: true });
    const ready = await deliveryJob(scope);
    expect(ready.revision).toBe(waiting.revision + 1);
    expect(ready.availableAt).toEqual(ready.updatedAt);
    publish.mockClear();
    await publishJobOutboxBatch(handle.db, { pendingOnly: true, publish });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ receipt: ready.receipt, availableAt: ready.availableAt }),
      expect.any(Function),
    );

    await handlers["bot.delivery"](scope, waiting.receipt);
    expect(await delivery(scope.deliveryId)).toMatchObject({ status: "queued" });
    await handlers["bot.delivery"](scope, ready.receipt);
    expect(await delivery(scope.deliveryId)).toMatchObject({ status: "admitted" });
  });

  test("opens a stable owner-only inbox for direct chat and preserves auxiliary chats", async () => {
    const open = (actor = userId, botId = senderId) => app.request(`/api/bots/${botId}/threads/inbox`, { method: "POST", headers: asUser(actor) });
    const stranger = await seedActor(handle.db);
    try {
      expect((await open(stranger)).status).toBe(404);
      expect((await open(userId, "invalid")).status).toBe(404);
      const [one, two] = await Promise.all([open(), open()]);
      expect(one.status).toBe(200);
      const inbox = (await one.json() as { thread: { id: string } }).thread.id;
      expect(await two.json()).toMatchObject({ thread: { id: inbox } });
      expect(inbox).not.toBe(source);
      const remove = await app.request(`/api/threads/${inbox}`, { method: "DELETE", headers: asUser(userId) });
      expect(remove.status).toBe(409);
      expect(await remove.json()).toEqual({ error: "thread_inbox" });
      expect((await history(inbox)).messages).toEqual([]);
    } finally { await deleteUsersByIds(handle.db, [stranger]); }
  });

  test("runs A to B to A through the model and AG-UI with an attributed, single automatic reply", async () => {
    await ensureDefaultPolicy(handle.db, { userId });
    await allowSend(senderId);
    const outsider = await seedActor(handle.db);
    onTestFinished(async () => { await deleteUsersByIds(scratch.handle.db, [outsider]); });
    await createBot(handle.db, { userId: outsider, name: "Foreign" });
    await createBot(handle.db, { userId, name: "Remote peer", runtimeKind: "agui_remote", runtimeEndpointUrl: "https://agent.example/agent" });
    const archived = await createBot(handle.db, { userId, name: "Archived peer" });
    await archiveBot(handle.db, { userId, botId: archived.id });
    const { emulator, runner, handlers } = await produceRequest([
      { response: { kind: "tool-calls", calls: [{ id: "call-roster", name: "tool_call", arguments: JSON.stringify({ id: "list_agents", arguments: {} }) }] } },
      send("call-send", { recipientAgentIds: [recipientId], text: "Check the report", replyToMessageId: null, paths: [] }),
      answer("I asked Recipient."),
      answer("The report is ready."),
      answer("Recipient confirmed the report is ready."),
    ]);
    const started = await submit(senderId, source);
    await runThread(runner, source, started.runId);
    const initial = await readSseEvents(started.response);
    const rosterResult = initial.find((event) => event.type === EventType.TOOL_CALL_RESULT &&
      (event as { toolCallId?: string }).toolCallId === "call-roster");
    expect(JSON.parse((rosterResult as unknown as { content: string }).content)).toEqual({
      agents: expect.arrayContaining([
        { id: recipientId, name: "Recipient", description: "", status: "ready", queuedMessages: 0, lastActivityAt: null },
        expect.objectContaining({ id: expect.any(String), name: "Assistant" }),
        expect.objectContaining({ id: expect.any(String), name: "Remote peer" }),
      ]),
    });
    expect(JSON.parse((rosterResult as unknown as { content: string }).content).agents).toHaveLength(3);
    const [request] = (await history(source)).mailbox!;
    // The sender's chat names who was asked and where the request stands.
    expect(request).toMatchObject({ direction: "outbound", recipientBotId: recipientId, recipientName: "Recipient", progress: "asked" });
    const deliveryScope = { userId, deliveryId: request!.deliveryId };
    await handlers["bot.delivery"](deliveryScope, (await deliveryJob(deliveryScope)).receipt);
    const runB = (await delivery(deliveryScope.deliveryId))!.recipientRunId!;
    expect((await history(source)).mailbox).toMatchObject([{ deliveryId: request!.deliveryId, progress: "working" }]);
    await runThread(runner, threadId, runB);
    const bTranscript = emulator.requests[3]!.body as { messages: { role: string; content: string }[] };
    expect(bTranscript.messages.some((message) => message.role === "user" && JSON.parse(message.content).senderName === "Sender")).toBe(true);
    await relay(handlers, deliveryScope.deliveryId, runB);
    const [reply] = (await history(threadId)).mailbox!;
    expect(reply).toMatchObject({ replyToMessageId: deliveryScope.deliveryId, text: "The report is ready.", expectsReply: false });
    expect((await history(source)).mailbox).toEqual(expect.arrayContaining([
      expect.objectContaining({ deliveryId: request!.deliveryId, direction: "outbound", progress: "replied" }),
      expect.objectContaining({ deliveryId: reply!.deliveryId, direction: "inbound", quote: "Check the report", sourceThreadId: threadId }),
    ]));
    const replyScope = { userId, deliveryId: reply!.deliveryId };
    await handlers["bot.delivery"](replyScope, (await deliveryJob(replyScope)).receipt);
    const received = await getBotDeliveryForThread(handle.db, { userId, threadId: source, messageId: replyScope.deliveryId });
    expect(received).toMatchObject({ status: "admitted", recipientThreadId: source });
    await runThread(runner, source, received!.recipientRunId!);
    expect((await history(source)).messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "user", content: "The report is ready.", botMessage: expect.objectContaining({
        senderName: "Recipient", replyToMessageId: deliveryScope.deliveryId, expectsReply: false,
        // A reply links to the chat it came from and quotes the request it answers.
        sourceThreadId: threadId, quote: "Check the report",
      }) }),
      expect.objectContaining({ role: "assistant", content: "Recipient confirmed the report is ready." }),
    ]));
    expect(await handle.db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId))).toHaveLength(2);
    expect(await handle.db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.operation, "enqueue")))).toEqual([]);
  });

  test.each(["answers", "is removed"] as const)("a request to two teammates comes back in one turn when the other %s", async (other) => {
    await allowSend(senderId);
    const checkerId = (await createBot(handle.db, { userId, name: "Checker" })).id;
    const checkerInbox = (await ensureLocalBotInbox(handle.db, { userId, botId: checkerId }))!.id;
    const { emulator, runner, handlers } = await produceRequest([
      send("call-fan-out", { recipientAgentIds: [recipientId, checkerId, recipientId], text: "Check the report" }),
      answer("I asked both."),
      answer("Recipient: the report is ready."),
      ...(other === "answers" ? [answer("Checker: the numbers add up.")] : []),
      answer("Both answered."),
    ]);
    const started = await submit(senderId, source);
    await runThread(runner, source, started.runId);
    const sent = (await readSseEvents(started.response)).find((event) => event.type === EventType.TOOL_CALL_RESULT) as unknown as { content: string };
    // One delivery per teammate, the repeated id counted once.
    expect(JSON.parse(sent.content)).toEqual({ status: "queued", deliveries: expect.arrayContaining([
      expect.objectContaining({ recipientAgentId: recipientId, threadId }),
      expect.objectContaining({ recipientAgentId: checkerId, threadId: checkerInbox }),
    ]) });
    const requests = await handle.db.select().from(botDeliveries).where(and(eq(botDeliveries.userId, userId), eq(botDeliveries.sourceThreadId, source)));
    expect(requests).toHaveLength(2);
    expect(new Set(requests.map((row) => row.originEffectId)).size).toBe(1);
    const toRecipient = requests.find((row) => row.recipientBotId === recipientId)!;
    const toChecker = requests.find((row) => row.recipientBotId === checkerId)!;
    const dispatch = async (deliveryId: string) => {
      const scope = { userId, deliveryId };
      await handlers["bot.delivery"](scope, (await deliveryJob(scope)).receipt);
      const [row] = await handle.db.select().from(botDeliveries).where(and(eq(botDeliveries.userId, userId), eq(botDeliveries.id, deliveryId)));
      return row!;
    };
    const runB = (await dispatch(toRecipient.id)).recipientRunId!;
    await runThread(runner, threadId, runB);
    await relay(handlers, toRecipient.id, runB);
    const replyFor = async (requestId: string) => (await handle.db.select().from(botDeliveries)
      .where(and(eq(botDeliveries.userId, userId), eq(botDeliveries.replyToMessageId, requestId))))[0];
    const fromRecipient = (await replyFor(toRecipient.id))!;
    // Held while the other teammate still has the request: it does not start a turn of its own.
    expect(await dispatch(fromRecipient.id)).toMatchObject({ status: "queued" });
    // Nor is it steered into a running turn: the answers to one request start together.
    expect(await listSteerableDeliveries(handle.db, { userId, threadId: source })).toEqual([]);

    if (other === "answers") {
      const runC = (await dispatch(toChecker.id)).recipientRunId!;
      await runThread(runner, checkerInbox, runC);
      // The other teammate's run ended, but its answer is not relayed yet: still held.
      expect(await dispatch(fromRecipient.id)).toMatchObject({ status: "queued" });
      await relay(handlers, toChecker.id, runC);
    } else {
      await archiveBot(handle.db, { userId, botId: checkerId });
      expect(await dispatch(toChecker.id)).toMatchObject({ status: "discarded" });
    }
    const joined = await dispatch(fromRecipient.id);
    expect(joined).toMatchObject({ status: "admitted" });
    const fromChecker = await replyFor(toChecker.id);
    if (other === "answers") {
      expect(fromChecker).toMatchObject({ status: "admitted", recipientRunId: joined.recipientRunId });
      // Its own job finds the delivery already admitted and starts nothing.
      expect(await dispatch(fromChecker!.id)).toMatchObject({ status: "admitted", recipientRunId: joined.recipientRunId });
    } else {
      expect(fromChecker).toBeUndefined();
    }
    await runThread(runner, source, joined.recipientRunId!);
    const turn = (emulator.requests.at(-1)!.body as { messages: { role: string; content: string }[] }).messages
      .filter((message) => message.role === "user").slice(other === "answers" ? -2 : -1).map((message) => JSON.parse(message.content));
    expect(turn).toEqual([
      expect.objectContaining({ senderName: "Recipient", text: "Recipient: the report is ready.", replyToMessageId: toRecipient.id }),
      ...(other === "answers" ? [expect.objectContaining({ senderName: "Checker", text: "Checker: the numbers add up.", replyToMessageId: toChecker.id })] : []),
    ]);
    expect((await history(source)).messages.filter((message) => message.role === "assistant" && message.content).map((message) => message.content))
      .toEqual(["I asked both.", "Both answered."]);
  });

  test("interrupt_agent takes back only the caller's own work and tells the teammate once", async () => {
    const runner = worker(scriptedRuntime().runtime);
    const { handlers } = runner;
    const first = await queue("Draft the report");
    const second = await queue("Then proofread it", { botId: senderId, threadId: (await createThread(handle.db, { userId, botId: senderId })).id });
    const firstScope = { userId, deliveryId: first.deliveryId };
    await handlers["bot.delivery"](firstScope, (await deliveryJob(firstScope)).receipt);
    const runB = (await delivery(first.deliveryId))!.recipientRunId!;
    const effectFor = async (callerBotId: string, thread: string) => {
      const runId = (await createRun(handle.db, { threadId: thread })).id;
      const { effect } = await recordEffect(handle.db, {
        userId, threadId: thread, runId, botId: callerBotId, toolCallId: crypto.randomUUID(), tool: "interrupt_agent", intent: "write",
        argsFingerprint: "c".repeat(64), decidedAuditId: crypto.randomUUID(), status: "executing",
      });
      return { effectId: effect.id, runId, thread };
    };
    const call = async (targetBotId: string, from?: { effectId: string; runId: string; thread: string }, callerBotId = senderId) => {
      const origin = from ?? await effectFor(callerBotId, callerBotId === senderId ? source : otherSourceRef.id);
      return interruptBotWork(handle.db, {
        userId, callerBotId, sourceThreadId: origin.thread, sourceRunId: origin.runId, effectId: origin.effectId,
        argsFingerprint: "c".repeat(64), targetBotId, reason: "Plans changed",
      });
    };
    const otherSourceRef = { id: "" };
    expect(await call(senderId)).toEqual({ status: "refused", reason: "self", cancelledMessages: 0 });
    expect(await call(crypto.randomUUID())).toEqual({ status: "not_found" });

    // Another bot's turn is not the caller's to stop; its queued requests are still taken back.
    const otherId = (await createBot(handle.db, { userId, name: "Other" })).id;
    const otherSource = (await createThread(handle.db, { userId, botId: otherId })).id;
    otherSourceRef.id = (await createThread(handle.db, { userId, botId: otherId })).id;
    const fromOther = await queue("Other work", { botId: otherId, threadId: otherSource });
    expect(await call(recipientId, undefined, otherId)).toEqual({ status: "refused", reason: "other_work", cancelledMessages: 1 });
    expect((await delivery(fromOther.deliveryId))).toMatchObject({ status: "discarded", discardReason: "cancelled" });
    expect((await getRunForThreadUser(handle.db, { userId, threadId, runId: runB }))!.stopRequestedAt).toBeNull();

    const origin = await effectFor(senderId, (await createThread(handle.db, { userId, botId: senderId })).id);
    const { effectId } = origin;
    const done = await call(recipientId, origin);
    expect(done).toEqual({ status: "done", interruptedRunId: runB, cancelledMessages: 1, stop: { threadId, runId: runB } });
    expect(await delivery(second.deliveryId)).toMatchObject({ status: "discarded", discardReason: "cancelled" });
    expect((await delivery(first.deliveryId))!.interruptedAt).toBeInstanceOf(Date);
    // The sender's chat no longer waits for a stopped request.
    expect((await history(source)).mailbox).toEqual(expect.arrayContaining([expect.objectContaining({ deliveryId: first.deliveryId, progress: "stopped" })]));
    // A repeated call (same effect) cancels nothing more and sends no second notice.
    expect(await call(recipientId, origin)).toMatchObject({ status: "done", interruptedRunId: runB, cancelledMessages: 0 });
    const notices = await handle.db.select().from(botDeliveries).where(and(eq(botDeliveries.userId, userId), eq(botDeliveries.originEffectId, effectId)));
    expect(notices).toEqual([expect.objectContaining({
      senderBotId: senderId, recipientBotId: recipientId, recipientThreadId: threadId, expectsReply: false, status: "queued",
      text: expect.stringContaining("Reason: Plans changed"),
    })]);

    // The stopped turn ends with no automatic reply to the caller.
    await requestRunStop(handle.db, { userId, threadId, runId: runB });
    await runThread(runner, threadId, runB);
    expect(await getRunForThreadUser(handle.db, { userId, threadId, runId: runB })).toMatchObject({ status: "cancelled" });
    const replyJob = await handle.db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId),
      eq(jobOutbox.key, backgroundJobKey({ name: "bot.reply", payload: { userId, deliveryId: first.deliveryId, runId: runB } }))));
    if (replyJob[0]) await relay(handlers, first.deliveryId, runB);
    expect(await handle.db.select().from(botDeliveries).where(and(eq(botDeliveries.userId, userId), eq(botDeliveries.replyToMessageId, first.deliveryId)))).toEqual([]);
  });

  test("a send names only other active teammates, and a reply goes to one sender", async () => {
    await allowSend(senderId);
    const { runner } = await produceRequest([
      send("self", { recipientAgentIds: [recipientId, senderId], text: "Check the report" }),
      send("reply-many", { recipientAgentIds: [recipientId, crypto.randomUUID()], text: "Done", replyToMessageId: crypto.randomUUID() }),
      answer("Nothing sent."),
    ]);
    const started = await submit(senderId, source);
    await runThread(runner, source, started.runId);
    const results = (await readSseEvents(started.response)).filter((frame) => frame.type === EventType.TOOL_CALL_RESULT)
      .map((frame) => (frame as unknown as { content: string }).content);
    expect(results).toEqual([expect.stringContaining("another active teammate"), expect.stringContaining("Only the current incoming request")]);
    expect(await handle.db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId))).toEqual([]);
  });

  test("reports ready, queued and working peers with their mailbox activity", async () => {
    const roster = async () => (await listLocalBotPeers(handle.db, { userId, botId: senderId })).agents.find((agent) => agent.id === recipientId);
    expect(await roster()).toMatchObject({ status: "ready", queuedMessages: 0, lastActivityAt: null });
    const request = await queue();
    expect(await roster()).toMatchObject({ status: "queued", queuedMessages: 1, lastActivityAt: expect.any(Date) });
    const busy = await createRun(handle.db, { threadId, status: "running" });
    expect(await roster()).toMatchObject({ status: "working", queuedMessages: 1, lastActivityAt: busy.createdAt });
    expect((await delivery(request.deliveryId))?.status).toBe("queued");
  });

  test("refuses a foreign peer in any send, files, and stores a maximum-length private message", async () => {
    await allowSend(senderId);
    const foreignUser = await seedActor(handle.db);
    onTestFinished(async () => { await deleteUsersByIds(scratch.handle.db, [foreignUser]); });
    const foreign = await createBot(handle.db, { userId: foreignUser, name: "Foreign peer" });
    const text = "ệ".repeat(100_000);
    const { runner } = await produceRequest([
      send("multi", { recipientAgentIds: [recipientId, foreign.id], text: "Check the report" }),
      send("files", { recipientAgentIds: [recipientId], text: "Check the report", paths: ["report.md"] }),
      send("foreign", { recipientAgentIds: [foreign.id], text: "Check the report" }),
      send("long", { recipientAgentIds: [recipientId], text, replyToMessageId: null, expectsReply: false, paths: [] }),
      answer("Sent."),
    ]);
    const started = await submit(senderId, source);
    await runThread(runner, source, started.runId);
    const resultFrames = (await readSseEvents(started.response)).filter((frame) => frame.type === EventType.TOOL_CALL_RESULT);
    expect(resultFrames.map((frame) => (frame as unknown as { content: string }).content)).toEqual([
      expect.stringContaining("recipient is unavailable"), expect.stringContaining("Attachment \"report.md\""),
      expect.stringContaining("recipient is unavailable"), expect.stringContaining('"status":"queued"'),
    ]);
    const [delivery] = await handle.db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId));
    expect(delivery).toMatchObject({ recipientBotId: recipientId, expectsReply: false, replyToMessageId: null, text });
    const audit = await listAuditEvents(handle.db, { userId, run: { threadId: source, runId: started.runId } });
    const decided = audit.find((event) => event.toolCallId === "long" && event.eventType === "action.decided");
    expect(decided).toMatchObject({ action: "send_message", decision: "allow" });
    expect(decided!.createdAt.getTime()).toBeLessThanOrEqual(delivery!.createdAt.getTime());
  });

  test("rejects new requests from a bot turn and routes one explicit reply to the fallback inbox when needed", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    await insertPolicyRule(handle.db, { userId, effect: "allow", match: { intents: ["write"] }, label: "Broad writes" });
    const request = await queue("Please send the result directly");
    const { runner, handlers, emulator } = await produceRequest([
      send("call-nested", { recipientAgentIds: [senderId], text: "Nested request" }),
      send("call-wrong", { recipientAgentIds: [senderId], text: "Wrong request", replyToMessageId: crypto.randomUUID() }),
      send("call-reply", { recipientAgentIds: [senderId], text: "Explicit reply", replyToMessageId: request.deliveryId }),
      answer("I replied."),
    ]);
    await handlers["bot.delivery"](request, (await deliveryJob(request)).receipt);
    const runId = (await delivery(request.deliveryId))!.recipientRunId!;
    await allowSend(recipientId);
    await runThread(runner, threadId, runId);
    expect(emulator.requests).toHaveLength(4);
    const audit = await listAuditEvents(handle.db, { userId, run: { threadId, runId } });
    expect(audit.filter((event) => event.action === "send_message" && event.eventType === "action.failed")).toHaveLength(2);
    await requestRunStop(handle.db, { userId, threadId: source, runId: (await delivery(request.deliveryId))!.sourceRunId });
    await archiveThread(handle.db, { userId, threadId: source });
    await relay(handlers, request.deliveryId, runId);
    const rows = await handle.db.select().from(botDeliveries).where(eq(botDeliveries.replyToMessageId, request.deliveryId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ text: "Explicit reply", expectsReply: false, recipientThreadId: source, originEffectId: expect.any(String) });
    const scope = { userId, deliveryId: rows[0]!.id };
    await handlers["bot.delivery"](scope, (await deliveryJob(scope)).receipt);
    const fallback = await ensureLocalBotInbox(handle.db, { userId, botId: senderId });
    const rerouted = await getBotDeliveryForThread(handle.db, { userId, threadId: fallback!.id, messageId: scope.deliveryId });
    expect(rerouted).toMatchObject({ status: "queued", recipientThreadId: fallback!.id });
    const storedEffect = (await handle.db.select().from(externalEffects).where(eq(externalEffects.id, rows[0]!.originEffectId!)))[0]!;
    const beforeRedirect = { userId, threadId, effectId: storedEffect.id, argsFingerprint: storedEffect.argsFingerprint };
    expect(await readBotDeliveryReceipt(handle.db, beforeRedirect)).toEqual({ status: "queued", deliveries: [{ recipientAgentId: senderId, messageId: scope.deliveryId, threadId: source }] });
    await handlers["bot.delivery"](scope, (await deliveryJob(scope)).receipt);
    expect(await getBotDeliveryForThread(handle.db, { userId, threadId: fallback!.id, messageId: scope.deliveryId })).toMatchObject({ status: "admitted" });
  });

  test("an ask rule on private sends asks over a broad allow, resumes the exact approved send, and a later deny wins", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    await insertPolicyRule(handle.db, { userId, effect: "allow", match: { intents: ["write"] }, label: "Broad writes" });
    await askBefore(handle.db, userId, ["send_message"]);
    const denied = send("call-denied", { recipientAgentIds: [recipientId], text: "Blocked send" });
    if (denied.response.kind !== "tool-calls") throw new Error("Expected a tool call");
    denied.response.afterFrame = async (index) => {
      if (index === 0) await insertPolicyRule(handle.db, {
        userId, botId: senderId, effect: "deny", match: { tools: ["send_message"] }, label: "Block sends",
      });
    };
    // The strictest rule wins: the ask beats the broad allow, and the deny added later beats both.
    const { runner, handlers } = await produceRequest([
      send("call-fyi", { recipientAgentIds: [recipientId], text: "For your information", expectsReply: false }),
      answer("Approved FYI queued."),
      answer("FYI read."),
      denied,
      answer("Did not send."),
    ]);
    const first = await submit(senderId, source);
    await runThread(runner, source, first.runId);
    const [interrupt] = await listThreadInterrupts(handle.db, { userId, threadId: source, open: true });
    expect(interrupt).toMatchObject({ status: "pending", toolCallId: "call-fyi" });
    expect((await history(source)).mailbox).toBeUndefined();
    await readSseEvents(first.response);
    const resumed = await submit(senderId, source, { resume: [{ interruptId: interrupt!.id, status: "resolved", payload: { approved: true } }] });
    await runThread(runner, source, resumed.runId);
    await readSseEvents(resumed.response);
    const [fyi] = (await history(source)).mailbox!;
    const fyiScope = { userId, deliveryId: fyi!.deliveryId };
    await handlers["bot.delivery"](fyiScope, (await deliveryJob(fyiScope)).receipt);
    await runThread(runner, threadId, (await delivery(fyiScope.deliveryId))!.recipientRunId!);
    const [receipt] = await handle.db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId));
    expect(receipt).toMatchObject({ expectsReply: false, originEffectId: interrupt!.effectId });
    await allowSend(senderId);
    const second = await submit(senderId, source);
    await runThread(runner, source, second.runId);
    await readSseEvents(second.response);
    expect(await handle.db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId))).toHaveLength(1);
    expect(await listThreadInterrupts(handle.db, { userId, threadId: source, open: true })).toEqual([]);
    expect(await listAuditEvents(handle.db, { userId, run: { threadId: source, runId: second.runId } })).toContainEqual(expect.objectContaining({
      action: "send_message", decision: "deny", carriedOut: false, decisionSource: "rule",
    }));
  });

  test("a stopped recipient produces one terminal reply without running its model", async () => {
    const request = await queue();
    const runner = worker(scriptedRuntime().runtime);
    const { handlers } = runner;
    await handlers["bot.delivery"](request, (await deliveryJob(request)).receipt);
    const runId = (await delivery(request.deliveryId))!.recipientRunId!;
    expect(await requestRunStop(handle.db, { userId, threadId, runId })).toBe("requested");
    await runThread(runner, threadId, runId);
    await archiveThread(handle.db, { userId, threadId: source });
    await relay(handlers, request.deliveryId, runId);
    const fallback = await ensureLocalBotInbox(handle.db, { userId, botId: senderId });
    const [reply] = await handle.db.select().from(botDeliveries).where(eq(botDeliveries.replyToMessageId, request.deliveryId));
    expect(reply).toMatchObject({
      sourceRunId: runId, recipientThreadId: fallback!.id, text: "The requested run was cancelled.", expectsReply: false,
    });
  });

  test("reads a committed receipt after the acknowledgement is lost and refuses to repeat an uncommitted effect", async () => {
    await allowSend(senderId);
    const run = await createRun(handle.db, { threadId: source });
    const scope = { userId, threadId: source, runId: run.id, botId: senderId, initiator: "person" as const };
    const lease = await claimRunLease(handle.db, { userId, threadId: source, runId: run.id, owner: crypto.randomUUID(), durationMs: 60_000 });
    if (!lease || typeof lease !== "object") throw new Error("Source lease is missing");
    const db = handle.db;
    let fault: "before" | "after" | undefined = "before";
    const isQueued = (value: unknown) => typeof value === "object" && value !== null && "receipt" in value;
    const failing = new Proxy(db, { get(target, key, receiver) {
      if (key !== "transaction") return Reflect.get(target, key, receiver);
      return async (operation: Parameters<typeof db.transaction>[0]) => {
        const result = await db.transaction(async (tx) => {
          const value = await operation(tx);
          if (fault === "before" && isQueued(value)) throw new Error("Connection failed before commit");
          return value;
        });
        if (fault === "after" && isQueued(result)) throw new Error("Connection failed after commit");
        return result;
      };
    } });
    const input = { recipientAgentIds: [recipientId], text: "Recover me" };
    const text = JSON.stringify(input);
    const tools = governedTools({
      db: failing, lease, scope, storedArguments: async () => text,
      gateway: createActionGateway({ audit: createDbAuditStore(db, lease), policies: createDbPolicySource(db) }),
    });
    const sendTool = tools.tools.find(({ name }) => name === "send_message")!;
    await expect(sendTool.execute(input, { toolCallId: "before" })).rejects.toMatchObject({ code: "failed" });
    fault = "after";
    await expect(sendTool.execute(input, { toolCallId: "before" })).rejects.toMatchObject({ code: "refused" });
    const receipt = await sendTool.execute(input, { toolCallId: "after" });
    fault = undefined;
    expect(receipt).toMatchObject({ status: "queued", deliveries: [{ threadId }] });
    expect(await sendTool.execute(input, { toolCallId: "after" })).toEqual(receipt);
    const effects = await db.select().from(externalEffects).where(eq(externalEffects.runId, run.id));
    expect(effects).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolCallId: "before", status: "failed" }),
      expect.objectContaining({ toolCallId: "after", status: "completed", argsFingerprint: argumentsFingerprint(text) }),
    ]));
    expect(await db.select().from(botDeliveries).where(eq(botDeliveries.userId, userId))).toHaveLength(1);
  });

  test.each([false, true])("preserves queued runs through a drain (worker starts drained: %s)", async (startsDrained) => {
    const report = vi.fn();
    const pool = createBackgroundJobPool({ connectionString: scratch.url, report });
    const publisher = new GraphileJobPublisher(pool, report);
    const owner = crypto.randomUUID();
    const begin = () => beginHostDrain(handle.db, { reason: "update", owner, ttlMs: 60_000 });
    const drainObserved = deferred();
    const host = new GraphileJobWorkerHost(pool, {
      isCurrent: (receipt) => isCurrentBackgroundJob(handle.db, receipt), report, onFatal: vi.fn(), concurrency: 1,
      drain: {
        async isActive() {
          const active = Boolean(await readHostDrain(handle.db));
          if (active) drainObserved.resolve();
          return active;
        },
        defer: (receipt) => deferBackgroundJob(handle.db, receipt),
      },
    });
    const script = scriptedRuntime();
    const entered = deferred();
    const finish = deferred();
    const completed = new Map<string, ReturnType<typeof deferred>>();
    const { handlers } = worker(script.runtime);
    const start = () => host.start({
      ...handlers,
      async "run.continue"(payload, receipt) {
        await handlers["run.continue"](payload, receipt);
        completed.get(payload.runId)?.resolve();
      },
    });
    const queueChat = async (botId: string, target: string) => {
      const db = handle.db;
      const bot = (await getAccessibleBot(db, { userId, botId }))!;
      const thread = (await getThreadForUser(db, { userId, threadId: target }))!;
      const runId = crypto.randomUUID();
      await admitRun(db, { actorId: userId, bot, thread, runId, userMessages: [{ id: crypto.randomUUID(), text: "Hello" }] });
      completed.set(runId, deferred());
      const queuedJob = { name: "run.continue", payload: { userId, threadId: target, runId } } as const;
      const { receipt } = await job(backgroundJobKey(queuedJob));
      await publisher.enqueue({ job: queuedJob, receipt }, { availableAt: new Date(0), maxAttempts: 10 });
      return { scope: queuedJob.payload, receipt };
    };
    try {
      let first: Awaited<ReturnType<typeof queueChat>> | undefined;
      if (startsDrained) {
        expect(await begin()).toBeDefined();
      } else {
        script.next(async ({ runId }, sink) => {
          entered.resolve();
          await finish.promise;
          await sink({ type: "run.completed", payload: { threadId, runId } });
        });
        first = await queueChat(recipientId, threadId);
        await start();
        await entered.promise;
        expect(await begin()).toBeDefined();
        expect(await countRunningHostRuns(handle.db)).toBe(1);
      }
      script.next(async ({ runId }, sink) => { await sink({ type: "run.completed", payload: { threadId: source, runId } }); });
      const queued = await queueChat(senderId, source);
      if (first) {
        finish.resolve();
        await completed.get(first.scope.runId)!.promise;
        expect(await getRunForThreadUser(handle.db, first.scope)).toMatchObject({ status: "completed" });
        const stored = (await loadThreadEvents(handle.db, first.scope)).filter((event) => event.runId === first.scope.runId);
        expect(stored[0]?.type).toBe("RUN_STARTED");
        expect(stored.slice(1).some((event) => event.type === "RUN_FINISHED")).toBe(true);
      }
      if (startsDrained) await start();
      await drainObserved.promise;
      const queuedJob = await pool.query("select attempts from graphile_worker.jobs where key = $1", [queued.receipt.key]);
      expect(queuedJob.rows).toEqual([{ attempts: 0 }]);
      expect(await getRunForThreadUser(handle.db, queued.scope)).toMatchObject({ status: "queued" });
      expect(await countRunningHostRuns(handle.db)).toBe(0);
      await endHostDrain(handle.db, owner);
      await host.refreshDrain();
      await completed.get(queued.scope.runId)!.promise;
      expect(await getRunForThreadUser(handle.db, queued.scope)).toMatchObject({ status: "completed" });
    } finally {
      finish.resolve();
      await host.stop();
      await endHostDrain(handle.db, owner);
      await publisher.close();
      await pool.end();
    }
  });

  test("runs a durable bot job through Graphile after the initial publisher is gone", async () => {
    const scope = await queue();
    const report = vi.fn();
    const pool = createBackgroundJobPool({ connectionString: scratch.url, report });
    const publisher = new GraphileJobPublisher(pool, report);
    const host = new GraphileJobWorkerHost(pool, {
      isCurrent: (receipt) => isCurrentBackgroundJob(handle.db, receipt), report, onFatal: vi.fn(),
    });
    const reconciler = createJobReconciler({ db: handle.db, publisher, leadership: createPostgresReconciliationLeadership(pool) });
    const script = scriptedRuntime();
    const { handlers } = worker(script.runtime);
    const admitted = deferred();
    const completed = deferred();
    script.next(async ({ runId }, sink) => { await sink({ type: "run.completed", payload: { threadId, runId } }); });
    try {
      const original = new GraphileJobPublisher(pool, report);
      await original.initialize();
      await original.close();
      await host.start({
        ...handlers,
        async "bot.delivery"(payload, receipt) {
          await handlers["bot.delivery"](payload, receipt);
          admitted.resolve();
        },
        async "run.continue"(payload, receipt) {
          await handlers["run.continue"](payload, receipt);
          completed.resolve();
        },
      });
      await reconciler.reconcile();
      await admitted.promise;
      await reconciler.reconcile();
      await completed.promise;
      const runId = (await delivery(scope.deliveryId))!.recipientRunId!;
      expect(await getRunForThreadUser(handle.db, { userId, threadId, runId })).toMatchObject({ status: "completed", initiator: "bot" });
    } finally {
      await host.stop();
      await reconciler.stop();
      await publisher.close();
      await pool.end();
    }
  });

  test("defers out-of-order jobs and waits for a stopped run to settle", async () => {
    const first = await queue("First");
    // The source lease can stop while the committed delivery is waiting. A different thread can send next.
    source = (await createThread(handle.db, { userId, botId: senderId })).id;
    const second = await queue("Second");
    const { handlers } = worker(scriptedRuntime().runtime);
    await handlers["bot.delivery"](second, (await deliveryJob(second)).receipt);
    expect((await deliveryJob(second)).revision).toBe(2);
    expect(await delivery(second.deliveryId)).toMatchObject({ status: "queued" });

    await handlers["bot.delivery"](first, (await deliveryJob(first)).receipt);
    const runId = (await delivery(first.deliveryId))!.recipientRunId!;
    const runScope = { userId, threadId, runId };
    expect(await requestRunStop(handle.db, runScope)).toBe("requested");
    await handlers["bot.delivery"](second, (await deliveryJob(second)).receipt);
    expect(await delivery(second.deliveryId)).toMatchObject({ status: "queued" });
    await handlers["run.continue"](runScope, (await runJob(runId)).receipt);
    expect(await getRunForThreadUser(handle.db, runScope)).toMatchObject({ status: "cancelled" });
    await handlers["bot.delivery"](second, (await deliveryJob(second)).receipt);
    const [firstMessage, secondMessage] = await loadMessages(handle.db, runScope);
    expect(firstMessage?.content).toMatchObject({ text: "First" });
    expect(secondMessage).toMatchObject({ parentId: firstMessage?.id, content: { text: "Second" } });
  });

  test("discards a delivery if its recipient is archived before dispatch", async () => {
    const scope = await queue();
    await archiveBot(handle.db, { userId, botId: recipientId });
    await worker(scriptedRuntime().runtime).handlers["bot.delivery"](scope, (await deliveryJob(scope)).receipt);
    expect(await delivery(scope.deliveryId)).toMatchObject({ status: "discarded", discardReason: "recipient_unavailable", recipientRunId: null });
    expect(await history()).toMatchObject({ headId: null, mailbox: [{ status: "discarded", discardReason: "recipient_unavailable" }] });
    expect((await deliveryJob(scope)).operation).toBe("cancel");
  });

  test("defers another delivery while approval is pending and restores bot policy and context on human resume", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "rules");
    await askBefore(handle.db, userId, ["rename_thread"]);
    const emulator = scriptTurns([
      { response: { kind: "tool-calls", text: [], calls: [{ id: "call_rename", name: "rename_thread", arguments: '{"title":"Reviewed"}' }] } },
      { response: { kind: "stream", chunks: ["Done."] } },
    ]);
    onTestFinished(() => emulator.stop());
    const { handlers } = worker(framesOf(emulator.runtime({ model: "emulator", })));
    const scope = await queue();
    await handlers["bot.delivery"](scope, (await deliveryJob(scope)).receipt);
    const runId = (await delivery(scope.deliveryId))!.recipientRunId!;
    const first = { userId, threadId, runId };
    await handlers["run.continue"](first, (await runJob(runId)).receipt);
    const [interrupt] = await listThreadInterrupts(handle.db, { userId, threadId, open: true });
    expect(interrupt).toMatchObject({ runId, status: "pending" });
    const ask = await listAuditEvents(handle.db, { userId, run: first });
    expect(ask).toContainEqual(expect.objectContaining({ eventType: "action.decided", initiatorKind: "bot", decision: "ask", action: "rename_thread" }));

    source = (await createThread(handle.db, { userId, botId: senderId })).id;
    const next = await queue("Second");
    await handlers["bot.delivery"](next, (await deliveryJob(next)).receipt);
    expect(await delivery(next.deliveryId)).toMatchObject({ status: "queued" });
    const resumedId = crypto.randomUUID();
    const forged = { deliveryId: crypto.randomUUID(), senderBotId: recipientId, senderName: "Forged", expectsReply: true };
    const response = await postRun(app, { userId, botId: recipientId, body: runBody({
      threadId, runId: resumedId, messages: [{ id: "human", role: "user", content: "Please proceed", botMessage: forged }],
      resume: [{ interruptId: interrupt!.id, status: "resolved", payload: { approved: true } }],
    }) });
    expect(response.status).toBe(200);
    const resumed = { userId, threadId, runId: resumedId };
    const intent = await loadExecutionIntent(handle.db, resumed);
    expect(intent).toMatchObject({ initiator: "bot", botMessage: { deliveryId: scope.deliveryId, senderBotId: senderId } });
    await handlers["run.continue"](resumed, (await runJob(resumedId)).receipt);
    expect((await readSseEvents(response)).at(-1)).toMatchObject({ type: EventType.RUN_FINISHED, outcome: { type: "success" } });
    const sent = (emulator.requests[1]!.body as { messages: { role: string; content: string }[] }).messages;
    expect(sent.filter((message) => message.role === "user").map((message) => message.content)).toEqual([
      JSON.stringify({ type: "ownbot.bot_message", ...intent!.botMessage, text: "Check the report" }), "Please proceed",
    ]);
    expect(await listAuditEvents(handle.db, { userId, run: first })).toContainEqual(expect.objectContaining({
      eventType: "action.approved", initiatorKind: "person", action: "rename_thread",
    }));
    expect(await listAuditEvents(handle.db, { userId, run: resumed })).toContainEqual(expect.objectContaining({
      eventType: "action.decided", initiatorKind: "bot", action: "rename_thread", decisionSource: "approval", carriedOut: true,
    }));
    await handlers["bot.delivery"](next, (await deliveryJob(next)).receipt);
    expect(await delivery(next.deliveryId)).toMatchObject({ status: "admitted" });
  });
});
