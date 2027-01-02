import { type ScriptedTurns, type ScriptedStep, scriptTurns } from "../fixtures/scripted-turns.ts";
import type { BaseEvent } from "@ag-ui/core";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { deleteUsersByIds, getRunForThreadUser, loadThreadEvents, maxThreadSeq } from "@ownbot/db";
import { framesOf as framedRuntime } from "@ownbot/runner/executor/internal-runtime.ts";
import {
  type AgentHarness,
  createAgentHarness,
  getMessages,
  postRun,
  readSseEvents,
  runBody,
  scriptedRuntime,
  seedActor,
} from "./index.ts";
import { askBefore, asUser, sseEvents } from "./harness.ts";
import { createApp } from "@ownbot/server";

/**
 * GET /api/threads/:id/events connects to a thread — the history before
 * its running run (MESSAGES_SNAPSHOT) or the stored events after a seq, then the running run from
 * its RUN_STARTED until its terminal. GET /messages names the running run and leaves its own
 * messages out.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

type Framed = { id?: number; event: BaseEvent & Record<string, unknown> };

/** The SSE body as frames, with the `id:` of those read from stored rows. */
async function framesOf(response: Response): Promise<Framed[]> {
  const out: Framed[] = [];
  for (const block of (await response.text()).split("\n\n")) {
    const lines = block.split("\n");
    const data = lines.find((line) => line.startsWith("data:"));
    if (!data) continue;
    const id = lines.find((line) => line.startsWith("id:"));
    out.push({
      ...(id ? { id: Number(id.slice("id:".length).trim()) } : {}),
      event: JSON.parse(data.slice("data:".length).trim()),
    });
  }
  return out;
}

const textOf = (frames: readonly Framed[]) =>
  frames
    .filter((frame) => frame.event.type === "TEXT_MESSAGE_CONTENT")
    .map((frame) => frame.event.delta as string)
    .join("");

describe.skipIf(!enabled)("connect to a thread (Postgres)", () => {
  let scripted: ReturnType<typeof scriptedRuntime>;
  let harness: AgentHarness;
  const actors: string[] = [];
  const emulators: ScriptedTurns[] = [];
  const harnesses: AgentHarness[] = [];
  const heldReplies: Array<() => void> = [];

  beforeAll(() => {
    scripted = scriptedRuntime();
    // Checkpoints off: a delta waits in memory until the next boundary, so a connect mid-run gets
    // stored rows, frames not stored yet, and live frames.
    harness = createAgentHarness({ runtime: scripted.runtime, eventPipeline: { checkpointMs: 0, batchMaxBytes: 64 * 1024, batchMaxFrames: 512 } });
  });

  afterEach(() => {
    for (const release of heldReplies.splice(0)) release();
  });

  afterAll(async () => {
    for (const each of [harness, ...harnesses]) await each?.runs.drain();
    if (harness) await deleteUsersByIds(harness.db, actors);
    for (const each of [harness, ...harnesses]) await each?.handle.close();
    for (const emulator of emulators) await emulator.stop();
  });

  async function makeActor(): Promise<string> {
    const id = await seedActor(harness.db);
    await askBefore(harness.db, id, ["rename_thread"]);
    actors.push(id);
    return id;
  }

  const connect = async (app: AgentHarness["app"], userId: string, threadId: string, query = "", headers: Record<string, string> = {}) =>
    app.request(`/api/threads/${threadId}/events${query}`, { headers: { ...asUser(userId), ...headers } });

  const say = (app: AgentHarness["app"], userId: string, threadId: string, text: string, runId = crypto.randomUUID()) =>
    postRun(app, { userId, body: runBody({ threadId, runId, messages: [{ id: crypto.randomUUID(), role: "user", content: text }] }) });

  /** A scripted run: "Xin " stored with its message, then holds; on release " chào" and completed. */
  function heldReply(): { release: () => void; messageId: string } {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    heldReplies.push(release);
    const messageId = crypto.randomUUID();
    scripted.next(async ({ threadId, runId }, events) => {
      await events({ type: "thread.message.created", payload: { threadId, runId, messageId, role: "assistant" } });
      await events({ type: "thread.progress", payload: { threadId, runId, messageId, delta: "Xin" } });
      await held;
      await events({ type: "thread.progress", payload: { threadId, runId, messageId, delta: " chào" } });
      await events({ type: "thread.message.ended", payload: { threadId, runId, messageId } });
      await events({ type: "run.completed", payload: { threadId, runId } });
    });
    return { release, messageId };
  }

  function quickReply(text: string): void {
    scripted.next(async ({ threadId, runId }, events) => {
      const messageId = crypto.randomUUID();
      await events({ type: "thread.message.created", payload: { threadId, runId, messageId, role: "assistant" } });
      await events({ type: "thread.progress", payload: { threadId, runId, messageId, delta: text } });
      await events({ type: "thread.message.ended", payload: { threadId, runId, messageId } });
      await events({ type: "run.completed", payload: { threadId, runId } });
    });
  }

  test("another user's thread and a malformed id are 404; an `after` that is not a seq of the thread is 400", async () => {
    const userId = await makeActor();
    const other = await makeActor();
    const threadId = crypto.randomUUID();
    quickReply("một");
    await readSseEvents(await say(harness.app, userId, threadId, "hi"));
    const max = await maxThreadSeq(harness.db, { threadId, userId });

    expect((await connect(harness.app, other, threadId)).status).toBe(404);
    expect((await connect(harness.app, userId, "not-a-uuid")).status).toBe(404);
    expect((await connect(harness.app, userId, crypto.randomUUID())).status).toBe(404);
    for (const after of ["abc", "-1", "1.5", String(max + 1), "99999999999999999999"]) {
      const response = await connect(harness.app, userId, threadId, `?after=${after}`);
      expect(response.status, after).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_after" });
    }
    expect((await connect(harness.app, userId, threadId, "", { "last-event-id": "x" })).status).toBe(400);
    expect((await connect(harness.app, userId, threadId, `?after=${max}`)).status).toBe(200);
  });

  test("no run playing: a MESSAGES_SNAPSHOT of the head branch, or the stored events after `after` with their seq as id; then the stream ends", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    quickReply("một");
    await readSseEvents(await say(harness.app, userId, threadId, "câu 1"));
    const between = await maxThreadSeq(harness.db, { threadId, userId });
    quickReply("hai");
    await readSseEvents(await say(harness.app, userId, threadId, "câu 2"));

    const snapshot = await framesOf(await connect(harness.app, userId, threadId));
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]!.id).toBeUndefined();
    expect(snapshot[0]!.event.type).toBe("MESSAGES_SNAPSHOT");
    expect((snapshot[0]!.event.messages as Array<{ role: string; content: string }>).map((m) => [m.role, m.content])).toEqual([
      ["user", "câu 1"],
      ["assistant", "một"],
      ["user", "câu 2"],
      ["assistant", "hai"],
    ]);

    const after = await framesOf(await connect(harness.app, userId, threadId, `?after=${between}`));
    const stored = (await loadThreadEvents(harness.db, { threadId, userId })).filter((row) => row.seq > between && !row.type.startsWith("ownbot."));
    expect(after.map((frame) => frame.id)).toEqual(stored.map((row) => row.seq));
    expect(after[0]!.event.type).toBe("RUN_STARTED");
    expect(after.at(-1)!.event.type).toBe("RUN_FINISHED");
    expect(textOf(after)).toBe("hai");

    // Last-Event-ID stands for `after` when there is none.
    const viaHeader = await framesOf(await connect(harness.app, userId, threadId, "", { "last-event-id": String(between) }));
    expect(viaHeader).toEqual(after);
  });

  test("a run playing: GET /messages names it and leaves its reply out; connect gives the history, then the run from RUN_STARTED to its end", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    quickReply("một");
    await readSseEvents(await say(harness.app, userId, threadId, "câu 1"));
    const before = await maxThreadSeq(harness.db, { threadId, userId });

    const runId = crypto.randomUUID();
    const { release, messageId } = heldReply();
    const posted = say(harness.app, userId, threadId, "câu 2", runId);
    const reading = posted.then((response) => readSseEvents(response));
    await expect.poll(() => harness.runs.isRunning(threadId)).toBe(true);
    // The run's message is stored (its START is a boundary); "Xin" waits in memory.
    await expect
      .poll(async () => (await loadThreadEvents(harness.db, { threadId, userId })).some((row) => row.type === "TEXT_MESSAGE_START" && row.runId === runId))
      .toBe(true);

    const listed = (await (await getMessages(harness.app, { userId, threadId })).json()) as {
      messages: Array<{ id: string; role: string; content: string }>;
      headId: string;
      activeRun: { runId: string; startSeq: number; startedAt?: string } | null;
    };
    // The run's creation time lets a status timer keep its count when the chat is shown again.
    const run = await getRunForThreadUser(harness.db, { userId, threadId, runId });
    expect(listed.activeRun).toEqual({ runId, startSeq: before + 1, startedAt: run!.createdAt.toISOString() });
    expect(listed.messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "câu 1"],
      ["assistant", "một"],
      ["user", "câu 2"],
    ]);
    expect(listed.headId).toBe(listed.messages.at(-1)!.id);
    expect(listed.messages.some((m) => m.id === messageId)).toBe(false);

    // A response is returned once its connect attached: both attach mid-run.
    const connected = await Promise.all([
      connect(harness.app, userId, threadId),
      connect(harness.app, userId, threadId, `?after=${listed.activeRun!.startSeq - 1}`),
    ]);
    release();
    const [snapshot, after, posts] = await Promise.all([framesOf(connected[0]), framesOf(connected[1]), reading]);

    expect(snapshot[0]!.event.type).toBe("MESSAGES_SNAPSHOT");
    expect((snapshot[0]!.event.messages as Array<{ content: string }>).map((m) => m.content)).toEqual(["câu 1", "một", "câu 2"]);
    for (const frames of [snapshot.slice(1), after]) {
      expect(frames[0]!.event).toMatchObject({ type: "RUN_STARTED", runId });
      expect(frames.at(-1)!.event).toMatchObject({ type: "RUN_FINISHED", runId });
      expect(textOf(frames)).toBe("Xin chào");
      // Stored rows carry their seq; the frame not stored yet ("Xin") and live frames do not.
      expect(frames[0]!.id).toBe(before + 1);
      expect(frames.find((frame) => frame.event.type === "TEXT_MESSAGE_CONTENT")!.id).toBeUndefined();
    }
    expect(textOf(posts.map((event) => ({ event: event as Framed["event"] })))).toBe("Xin chào");

    await harness.runs.drain();
    const done = (await (await getMessages(harness.app, { userId, threadId })).json()) as { activeRun: unknown; messages: unknown[] };
    expect(done.activeRun).toBeNull();
    expect(done.messages).toHaveLength(4);
  });

  test("parity baseline: reconnect folds an uncheckpointed reply and replays its terminal exactly once", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    let entered!: () => void;
    let release!: () => void;
    const emitted = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    scripted.next(async ({ threadId, runId }, emit) => {
      const messageId = crypto.randomUUID();
      await emit({ type: "thread.message.created", payload: { threadId, runId, messageId, role: "assistant" } });
      await emit({ type: "thread.progress", payload: { threadId, runId, messageId, delta: "first" } });
      entered();
      await held;
      await emit({ type: "thread.progress", payload: { threadId, runId, messageId, delta: " second" } });
      await emit({ type: "thread.message.ended", payload: { threadId, runId, messageId } });
      await emit({ type: "run.completed", payload: { threadId, runId } });
    });
    const posted = say(harness.app, userId, threadId, "hello").then(readSseEvents);
    try {
      await emitted;
      const history = await loadThreadEvents(harness.db, { userId, threadId });
      expect(history.some((row) => row.type === "TEXT_MESSAGE_CONTENT")).toBe(false);
      const live = await connect(harness.app, userId, threadId);
      const reading = framesOf(live);
      release();
      const [attached] = await Promise.all([reading, posted]);
      await harness.runs.drain();
      const replay = await framesOf(await connect(harness.app, userId, threadId, "?after=0"));
      expect(textOf(attached)).toBe("first second");
      expect(textOf(replay)).toBe(textOf(attached));
      for (const frames of [attached, replay]) {
        expect(frames.filter(({ event }) => event.type === "RUN_FINISHED" || event.type === "RUN_ERROR")).toHaveLength(1);
      }
      const terminal = replay.at(-1)!;
      expect(terminal.id).toBeTypeOf("number");
      expect(await framesOf(await connect(harness.app, userId, threadId, "", { "last-event-id": String(terminal.id) }))).toEqual([]);
    } finally {
      release();
      await posted;
    }
  });

  test("in-process: a resent run request follows the run its run id started and stores nothing twice", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    heldReplies.push(() => release());
    const held = new Promise<void>((resolve) => { release = resolve; });
    scripted.next(async ({ threadId, runId }, emit) => {
      const messageId = crypto.randomUUID();
      await emit({ type: "thread.message.created", payload: { threadId, runId, messageId, role: "assistant" } });
      await emit({ type: "thread.progress", payload: { threadId, runId, messageId, delta: "Xin" } });
      entered();
      await held;
      await emit({ type: "thread.progress", payload: { threadId, runId, messageId, delta: " chào" } });
      await emit({ type: "thread.message.ended", payload: { threadId, runId, messageId } });
      await emit({ type: "run.completed", payload: { threadId, runId } });
    });
    const first = say(harness.app, userId, threadId, "xin chào", runId).then(framesOf);
    await started;
    const resent = await say(harness.app, userId, threadId, "xin chào", runId);
    expect(resent.status).toBe(200);
    const joined = framesOf(resent);
    release();
    const [original, followed] = await Promise.all([first, joined]);
    await harness.runs.drain();
    expect(textOf(original)).toBe("Xin chào");
    expect(textOf(followed)).toBe("Xin chào");
    expect(followed.filter(({ event }) => event.type === "RUN_FINISHED" || event.type === "RUN_ERROR")).toHaveLength(1);
    // After the run ends, a late resend still follows it instead of failing on the taken id.
    expect(textOf(await framesOf(await say(harness.app, userId, threadId, "xin chào", runId)))).toBe("Xin chào");
    const history = await (await getMessages(harness.app, { userId, threadId })).json() as { messages: Array<{ role: string }> };
    expect(history.messages.filter(({ role }) => role === "user")).toHaveLength(1);
    expect((await loadThreadEvents(harness.db, { userId, threadId })).filter((row) => row.type === "RUN_STARTED")).toHaveLength(1);
  });

  test("durable: a resent run request follows the queued run instead of admitting a second one", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    // No worker: the admitted run stays queued, as it does while the worker is busy.
    const app = createApp({ db: harness.db, durable: true, listen: harness.handle.listen });
    const firstEvent = async (response: Response) => {
      expect(response.status).toBe(200);
      for await (const event of sseEvents(response)) return event;
    };
    expect(await firstEvent(await say(app, userId, threadId, "xin chào", runId))).toMatchObject({ type: "RUN_STARTED", runId });
    expect(await firstEvent(await say(app, userId, threadId, "xin chào", runId))).toMatchObject({ type: "RUN_STARTED", runId });
    expect((await loadThreadEvents(harness.db, { userId, threadId })).filter((row) => row.type === "RUN_STARTED")).toHaveLength(1);
    const history = await (await getMessages(app, { userId, threadId })).json() as { messages: Array<{ role: string }>; activeRun: { runId: string } | null };
    expect(history.messages.filter(({ role }) => role === "user")).toHaveLength(1);
    expect(history.activeRun?.runId).toBe(runId);
    const stopped = await app.request(`/api/threads/${threadId}/runs/${runId}/stop`, { method: "POST", headers: asUser(userId) });
    expect(stopped.status).toBe(202);
  });

  test("a run that ended between GET /messages and connect: `after` still gives it whole, terminal included", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    const { release } = heldReply();
    const reading = say(harness.app, userId, threadId, "câu 1").then((response) => readSseEvents(response));
    await expect.poll(() => harness.runs.isRunning(threadId)).toBe(true);
    const listed = (await (await getMessages(harness.app, { userId, threadId })).json()) as { activeRun: { startSeq: number } };
    release();
    await reading;
    await harness.runs.drain();

    const frames = await framesOf(await connect(harness.app, userId, threadId, `?after=${listed.activeRun.startSeq - 1}`));
    expect(frames[0]!.event.type).toBe("RUN_STARTED");
    expect(frames.at(-1)!.event.type).toBe("RUN_FINISHED");
    expect(textOf(frames)).toBe("Xin chào");
  });

  test("a resumed run after an approval: GET /messages keeps its tool result for the earlier call, leaves out its reply", async () => {
    const RENAME: ScriptedStep = {
      response: {
        kind: "tool-calls",
        text: ["Tôi sẽ đổi tên."],
        calls: [{ id: "call_rename", name: "rename_thread", arguments: '{"title":"Kế hoạch"}' }],
      },
    };
    const SLOW: ScriptedStep = { response: { kind: "stream", chunks: ["Đã ", "đổi ", "tên."], delayMs: 400 } };
    const emulator = scriptTurns([RENAME, SLOW]);
    emulators.push(emulator);
    const llm = createAgentHarness({
      runtime: framedRuntime(emulator.runtime({ model: "emulator", timeoutMs: 5000 })),
    });
    harnesses.push(llm);
    const userId = await makeActor();
    const threadId = crypto.randomUUID();

    const first = await readSseEvents(await say(llm.app, userId, threadId, "Đổi tên cuộc trò chuyện"));
    const interrupt = (first.at(-1) as BaseEvent & { outcome: { interrupts: Array<{ id: string }> } }).outcome.interrupts[0]!;
    const resumedRunId = crypto.randomUUID();
    const resumed = postRun(llm.app, {
      userId,
      body: runBody({
        threadId,
        runId: resumedRunId,
        messages: [],
        resume: [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }],
      }),
    }).then((response) => readSseEvents(response));
    // The tool ran and its result is stored; the model's answer is still streaming.
    await expect
      .poll(async () => (await loadThreadEvents(llm.db, { threadId, userId })).some((row) => row.type === "TEXT_MESSAGE_START" && row.runId === resumedRunId))
      .toBe(true);

    const listed = (await (await getMessages(llm.app, { userId, threadId })).json()) as {
      messages: Array<{ id: string; role: string; toolCallId?: string }>;
      headId: string;
      activeRun: { runId: string } | null;
    };
    expect(listed.activeRun?.runId).toBe(resumedRunId);
    expect(listed.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(listed.messages[2]!.toolCallId).toBe("call_rename");
    expect(listed.headId).toBe(listed.messages[2]!.id);

    expect((await resumed).at(-1)?.type).toBe("RUN_FINISHED");
  });
});
