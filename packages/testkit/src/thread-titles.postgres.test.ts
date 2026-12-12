import { afterAll, afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { deleteUsersByIds, threads, updateBot, usageRecords } from "@ownbot/db";
import { type LogCapture, captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { type ThreadTitleJob, createThreadTitler } from "@ownbot/runner/executor/thread-title.ts";
import { createApp } from "@ownbot/server";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { type ScriptedTurns, type ScriptedStep, scriptTurns } from "../fixtures/scripted-turns.ts";
import { type AgentHarness, createAgentHarness, seededBotId, postRun, readSseEvents, runBody, seedActor, asUser } from "@ownbot/testkit";
import { seedBot } from "@ownbot/db/test-seed";

const enabled = process.env.VERIFY_DATABASE === "1";

/** The title jobs' log lines. */
const titleEvents = (logs: LogCapture) => logs.events.filter((entry) => String(entry.event).startsWith("thread.title"));

function userMessage(text: string): { id: string; role: "user"; content: string } {
  return { id: crypto.randomUUID(), role: "user", content: text };
}

describe.skipIf(!enabled)("first-message thread title", () => {
  let harness: AgentHarness;
  const actors: string[] = [];

  beforeAll(() => {
    harness = createAgentHarness();
  });

  afterAll(async () => {
    if (!harness) return;
    await deleteUsersByIds(harness.db, actors);
    await harness.handle.close();
  });

  async function makeActor(): Promise<string> {
    const id = await seedActor(harness.db);
    actors.push(id);
    return id;
  }

  async function say(userId: string, threadId: string, text: string): Promise<void> {
    const response = await postRun(harness.app, {
      userId,
      body: runBody({ threadId, messages: [userMessage(text)] }),
    });
    expect(response.status).toBe(200);
    expect((await readSseEvents(response)).at(-1)?.type).toBe("RUN_FINISHED");
  }

  async function titleOf(threadId: string) {
    const [row] = await harness.db
      .select({ title: threads.title, source: threads.titleSource })
      .from(threads)
      .where(eq(threads.id, threadId));
    return row;
  }

  test("the first message of a new thread titles it, cut to 60 characters; later messages do not", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    const first = `  Lên kế hoạch\n\nđi Huế 3 ngày ${"và ăn bún bò ".repeat(10)}`;
    await say(userId, threadId, first);

    const title = await titleOf(threadId);
    expect(title?.source).toBe("first_message");
    expect(title?.title?.startsWith("Lên kế hoạch đi Huế 3 ngày và ăn bún bò")).toBe(true);
    expect(Array.from(title?.title ?? "").length).toBeLessThanOrEqual(60);
    expect(title?.title?.endsWith("…")).toBe(true);

    await say(userId, threadId, "Something else entirely");
    expect(await titleOf(threadId)).toEqual(title);
  });

  test("a title the user gave (create, rename) is kept by the first run", async () => {
    const userId = await makeActor();
    const botId = await seededBotId(harness.app, userId);
    const headers = { "content-type": "application/json", ...asUser(userId) };

    const created = await harness.app.request(`/api/bots/${botId}/threads`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Named at creation" }),
    });
    const { thread } = (await created.json()) as { thread: { id: string } };
    await say(userId, thread.id, "hello");
    expect(await titleOf(thread.id)).toEqual({ title: "Named at creation", source: "user" });

    const renamed = (
      (await (await harness.app.request(`/api/bots/${botId}/threads`, { method: "POST", headers, body: "{}" })).json()) as {
        thread: { id: string };
      }
    ).thread;
    await harness.app.request(`/api/threads/${renamed.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ title: "Renamed first" }),
    });
    await say(userId, renamed.id, "hello");
    expect(await titleOf(renamed.id)).toEqual({ title: "Renamed first", source: "user" });
  });

  test("an untitled thread that already has messages is not titled by a later message", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    await say(userId, threadId, "first");
    // As a thread written before the server titled threads: messages, no title.
    await harness.db.update(threads).set({ title: null, titleSource: null }).where(eq(threads.id, threadId));

    await say(userId, threadId, "second");
    expect(await titleOf(threadId)).toEqual({ title: null, source: null });
  });
});

describe.skipIf(!enabled)("generated thread title", () => {
  let harness: AgentHarness;
  const actors: string[] = [];
  const emulators: ScriptedTurns[] = [];
  /** Every title job the app started, to await before checking. */
  let jobs: Promise<void>[] = [];

  beforeAll(() => {
    harness = createAgentHarness();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    jobs = [];
  });

  afterAll(async () => {
    while (emulators.length > 0) await emulators.pop()!.stop();
    if (!harness) return;
    await deleteUsersByIds(harness.db, actors);
    await harness.handle.close();
  });

  async function makeActor(): Promise<string> {
    const id = await seedActor(harness.db);
    actors.push(id);
    return id;
  }

  const usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 };
  const REPLY: ScriptedStep = { response: { kind: "stream", chunks: ["Đây là lịch trình ", "3 ngày ở Huế."], usage } };
  const TITLE: ScriptedStep = {
    response: { kind: "stream", chunks: ['"Lịch trình ', 'Huế 3 ngày."'], usage: { prompt_tokens: 60, completion_tokens: 6, total_tokens: 66 } },
  };

  /** An app on a fresh emulator whose title jobs are collected in `jobs`. */
  async function setup(steps: ScriptedStep[], titler: { enabled?: boolean; model?: string } = {}) {
    const emulator = scriptTurns(steps);
    emulators.push(emulator);
    const runtime = framesOf(emulator.runtime({ model: "emulator-model", provider: "openai-compatible",
      timeoutMs: 5000,
      priceInPerMTok: 2,
      priceOutPerMTok: 4, }));
    const titleThread = createThreadTitler({ db: harness.db, runtime, enabled: titler.enabled ?? true, model: titler.model });
    const runs = new RunRegistry({ db: harness.db });
    const app = createApp({ durable: false,
      db: harness.db,
      runtime,
      titleThread: (job) => {
        const job$ = titleThread(job);
        jobs.push(job$);
        return job$;
      },
      runs,
    });
    return { emulator, app, titleThread, runs };
  }

  async function say(app: ReturnType<typeof createApp>, userId: string, threadId: string, text: string): Promise<void> {
    const response = await postRun(app, { userId, body: runBody({ threadId, messages: [userMessage(text)] }) });
    expect(response.status).toBe(200);
    expect((await readSseEvents(response)).at(-1)).toMatchObject({ type: "RUN_FINISHED" });
  }

  async function titleOf(threadId: string) {
    const [row] = await harness.db
      .select({ title: threads.title, source: threads.titleSource })
      .from(threads)
      .where(eq(threads.id, threadId));
    return row;
  }

  const usageRows = (userId: string, threadId: string) =>
    harness.db
      .select()
      .from(usageRecords)
      .where(and(eq(usageRecords.userId, userId), eq(usageRecords.threadId, threadId)));

  test("after the first run the title is generated from the first exchange, booked as one usage row", async () => {
    const userId = await makeActor();
    const { emulator, app } = await setup([REPLY, TITLE]);
    const threadId = crypto.randomUUID();
    const logs = captureLogs();
    onTestFinished(() => logs.restore());

    await say(app, userId, threadId, "Lên kế hoạch đi Huế 3 ngày giúp tôi");
    expect(jobs).toHaveLength(1);
    await Promise.all(jobs);

    expect(await titleOf(threadId)).toEqual({ title: "Lịch trình Huế 3 ngày", source: "ai" });
    expect(titleEvents(logs)).toEqual([
      { event: "thread.title_generated", threadId, runId: expect.any(String), written: true, durationMs: expect.any(Number) },
    ]);
    expect(logs.output()).not.toContain("Huế");
    expect(emulator.requests).toHaveLength(2);
    const body = emulator.requests[1]!.body as { model: string; tools?: unknown; messages: Array<{ role: string; content: string }> };
    expect(body.model).toBe("emulator-model");
    expect(body.tools).toBeUndefined();
    expect(body.messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(body.messages[1]!.content).toContain("Lên kế hoạch đi Huế 3 ngày giúp tôi");
    expect(body.messages[1]!.content).toContain("Đây là lịch trình 3 ngày ở Huế.");

    // The run's call and the title call, each one row booked on the run.
    const rows = await usageRows(userId, threadId);
    expect(rows).toHaveLength(2);
    const runId = rows[0]!.runId;
    expect(rows.map((row) => row.runId)).toEqual([runId, runId]);
    expect(rows.map((row) => [row.source, row.model, row.inputTokens, row.outputTokens].join(" ")).sort()).toEqual([
      "llm_call emulator-model 120 30",
      "llm_call emulator-model 60 6",
    ]);

    // A second run asks for no title.
    await say(app, userId, threadId, "Thêm ngày thứ tư");
    await Promise.all(jobs);
    expect(emulator.requests).toHaveLength(3);
    expect(await titleOf(threadId)).toEqual({ title: "Lịch trình Huế 3 ngày", source: "ai" });
  });

  test("a run the client left right after RUN_STARTED completes in the background and still gets its title", async () => {
    const userId = await makeActor();
    const slowReply: ScriptedStep = { response: { kind: "stream", chunks: ["Đây là lịch trình ", "3 ngày ở Huế."], delayMs: 100, usage } };
    const { app, runs } = await setup([slowReply, TITLE]);
    const threadId = crypto.randomUUID();

    const response = await postRun(app, { userId, body: runBody({ threadId, messages: [userMessage("Lên kế hoạch đi Huế")] }) });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("RUN_STARTED");
    await reader.cancel();

    await runs.drain();
    expect(jobs).toHaveLength(1);
    await Promise.all(jobs);
    expect(await titleOf(threadId)).toEqual({ title: "Lịch trình Huế 3 ngày", source: "ai" });
  });

  test("the bot's model by default, THREAD_TITLE_MODEL when set", async () => {
    const userId = await makeActor();
    const bot = await seedBot(harness.db, { userId });
    await updateBot(harness.db, { botId: bot.id, userId, fields: { modelId: "bot-model" } });

    const byBot = await setup([REPLY, TITLE]);
    await say(byBot.app, userId, crypto.randomUUID(), "hello");
    await Promise.all(jobs);
    expect((byBot.emulator.requests[1]!.body as { model: string }).model).toBe("bot-model");

    const byEnv = await setup([REPLY, TITLE], { model: "small-title-model" });
    await say(byEnv.app, userId, crypto.randomUUID(), "hello");
    await Promise.all(jobs);
    expect((byEnv.emulator.requests[0]!.body as { model: string }).model).toBe("bot-model");
    expect((byEnv.emulator.requests[1]!.body as { model: string }).model).toBe("small-title-model");
  });

  test("a rename while the title is being written wins", async () => {
    const userId = await makeActor();
    const slowTitle: ScriptedStep = { response: { kind: "stream", chunks: ["Too", " late"], delayMs: 400 } };
    const { emulator, app } = await setup([REPLY, slowTitle]);
    const threadId = crypto.randomUUID();

    await say(app, userId, threadId, "hello there");
    await vi.waitFor(() => expect(emulator.requests).toHaveLength(2));
    const renamed = await app.request(`/api/threads/${threadId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: JSON.stringify({ title: "Tên của tôi" }),
    });
    expect(renamed.status).toBe(200);
    await Promise.all(jobs);

    expect(await titleOf(threadId)).toEqual({ title: "Tên của tôi", source: "user" });
    // The call was made: it is booked even though its title was not used.
    expect(await usageRows(userId, threadId)).toHaveLength(2);
  });

  test("a title the user set before the run ends is never replaced, and no call is made", async () => {
    const userId = await makeActor();
    const { emulator, app } = await setup([REPLY, TITLE]);
    const botId = await seededBotId(app, userId);
    const headers = { "content-type": "application/json", ...asUser(userId) };
    const created = await app.request(`/api/bots/${botId}/threads`, { method: "POST", headers, body: JSON.stringify({ title: "Của tôi" }) });
    const { thread } = (await created.json()) as { thread: { id: string } };

    await say(app, userId, thread.id, "hello");
    await Promise.all(jobs);

    expect(await titleOf(thread.id)).toEqual({ title: "Của tôi", source: "user" });
    expect(emulator.requests).toHaveLength(1);
  });

  test("a failed call keeps the first-message title, logs metadata only, and still books its row", async () => {
    const userId = await makeActor();
    const { emulator, app } = await setup([REPLY, { response: { kind: "error", status: 500, message: "boom" } }]);
    const threadId = crypto.randomUUID();
    const logs = captureLogs();
    onTestFinished(() => logs.restore());

    await say(app, userId, threadId, "bí mật: kế hoạch Huế");
    await Promise.all(jobs);

    expect(emulator.requests).toHaveLength(2);
    expect(await titleOf(threadId)).toEqual({ title: "bí mật: kế hoạch Huế", source: "first_message" });
    const rows = await usageRows(userId, threadId);
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.usageMissing)).toHaveLength(1);
    expect(titleEvents(logs)).toEqual([
      {
        event: "thread.title_failed",
        threadId,
        runId: rows[0]!.runId,
        reason: "error",
        errorName: "Error",
        durationMs: expect.any(Number),
      },
    ]);
    expect(logs.output()).not.toContain("bí mật");
  });

  test("an empty answer keeps the first-message title", async () => {
    const userId = await makeActor();
    const { app } = await setup([REPLY, { response: { kind: "stream", chunks: ['""', "\n"] } }]);
    const threadId = crypto.randomUUID();
    const logs = captureLogs();
    onTestFinished(() => logs.restore());
    await say(app, userId, threadId, "hello there");
    await Promise.all(jobs);
    expect(await titleOf(threadId)).toEqual({ title: "hello there", source: "first_message" });
    expect(titleEvents(logs)).toEqual([
      { event: "thread.title_failed", threadId, runId: expect.any(String), reason: "empty", durationMs: expect.any(Number) },
    ]);
  });

  test("disabled (THREAD_TITLES=off): no call, the first-message title stays", async () => {
    const userId = await makeActor();
    const { emulator, app } = await setup([REPLY, TITLE], { enabled: false });
    const threadId = crypto.randomUUID();

    await say(app, userId, threadId, "hello there");
    await Promise.all(jobs);

    expect(emulator.requests).toHaveLength(1);
    expect(await usageRows(userId, threadId)).toHaveLength(1);
    expect(await titleOf(threadId)).toEqual({ title: "hello there", source: "first_message" });
  });

  test("another user's thread is never read, called about or titled", async () => {
    const alice = await makeActor();
    const bob = await makeActor();
    // Alice's thread keeps its first-message title (titles off for her run).
    const off = await setup([REPLY], { enabled: false });
    const aliceThread = crypto.randomUUID();
    await say(off.app, alice, aliceThread, "alice's plan");
    const before = await titleOf(aliceThread);
    expect(before).toEqual({ title: "alice's plan", source: "first_message" });
    const { emulator, app, titleThread } = await setup([REPLY, TITLE]);

    // A job naming Alice's thread with Bob as the user (never built by the server, which takes ids
    // from the run) finds no thread of Bob's: nothing is called or written.
    const bobBot = await seedBot(harness.db, { userId: bob });
    const forged: ThreadTitleJob = { userId: bob, botId: bobBot.id, threadId: aliceThread, runId: crypto.randomUUID() };
    await titleThread(forged);
    expect(emulator.requests).toHaveLength(0);
    expect(await titleOf(aliceThread)).toEqual(before);
    expect(await usageRows(bob, aliceThread)).toHaveLength(0);

    // Bob's own run titles only Bob's thread.
    const bobThread = crypto.randomUUID();
    await say(app, bob, bobThread, "bob's plan");
    await Promise.all(jobs);
    expect(await titleOf(bobThread)).toMatchObject({ source: "ai" });
    expect(await titleOf(aliceThread)).toEqual(before);
  });
});
