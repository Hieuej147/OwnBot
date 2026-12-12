import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  archiveBot,
  countMessages,
  createBot,
  deleteUsersByIds,
  getLatestRunForThread,
  getThreadForUser,
  loadMessages,
  updateBot,
} from "@ownbot/db";
import { messageText } from "@ownbot/runner/executor/run-executor.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import type { RunInput } from "@ownbot/runner/executor/agent-runtime.ts";
import { createApp } from "@ownbot/server";
import { type AgentHarness, createAgentHarness, postRun, readSseEvents, runBody, seedActor } from "@ownbot/testkit";
import { SEED_BOT_INSTRUCTIONS, seedBot } from "@ownbot/db/test-seed";

const enabled = process.env.VERIFY_DATABASE === "1";
function userMessage(text: string): { id: string; role: "user"; content: string } {
  return { id: crypto.randomUUID(), role: "user", content: text };
}

describe.skipIf(!enabled)("runs go through an owned, active bot", () => {
  let harness: AgentHarness;
  const captured: RunInput[] = [];
  const actors: string[] = [];

  beforeAll(() => {
    harness = createAgentHarness({
      runtime: framesOf({
        async run(input, emit) {
          captured.push(input);
          const { threadId, runId } = input;
          await emit({ type: "thread.progress", payload: { threadId, runId, messageId: crypto.randomUUID(), delta: "ok" } });
          await emit({ type: "run.completed", payload: { threadId, runId } });
        },
      }),
    });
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

  /** Runs one turn and returns the input the runtime received. */
  async function runAndCapture(input: {
    userId: string;
    botId: string;
    threadId?: string;
    text?: string;
  }): Promise<RunInput> {
    const before = captured.length;
    const response = await postRun(harness.app, {
      userId: input.userId,
      botId: input.botId,
      body: runBody({
        threadId: input.threadId ?? crypto.randomUUID(),
        messages: [userMessage(input.text ?? "hello")],
      }),
    });
    expect(response.status).toBe(200);
    const events = await readSseEvents(response);
    expect(events.at(-1)?.type).toBe("RUN_FINISHED");
    expect(captured).toHaveLength(before + 1);
    return captured[before]!;
  }

  test("a CLI run by a non-owner without shared access fails without calling the test runtime", async () => {
    const userId = await makeActor();
    const bot = await createBot(harness.db, { userId, name: "CLI", runtimeKind: "cli", provider: "codex" });
    const before = captured.length;
    const response = await postRun(harness.app, {
      userId, botId: bot.id,
      body: runBody({ threadId: crypto.randomUUID(), messages: [userMessage("hello")] }),
    });
    expect(response.status).toBe(200);
    expect((await readSseEvents(response)).at(-1)).toMatchObject({
      type: "RUN_ERROR", code: "provider", message: "This provider is unavailable for this bot.",
    });
    expect(captured).toHaveLength(before);
  });

  test("an unconfigured CLI bot receives a provider setup error and keeps its first-message title", async () => {
    const userId = await makeActor();
    const bot = await createBot(harness.db, { userId, name: "Unconfigured" });
    const app = createApp({ db: harness.db, durable: false });
    const threadId = crypto.randomUUID();
    const response = await postRun(app, {
      userId, botId: bot.id, body: runBody({ threadId, messages: [userMessage("Plan a trip")] }),
    });
    expect(response.status).toBe(200);
    expect((await readSseEvents(response)).at(-1)).toMatchObject({
      type: "RUN_ERROR", code: "provider", message: "Choose a provider in this bot's settings before running it.",
    });
    expect(await getThreadForUser(harness.db, { userId, threadId })).toMatchObject({ title: "Plan a trip", titleSource: "first_message" });
  });

  test("the run receives the bot's instructions and user message", async () => {
    const userId = await makeActor();
    const bot = await createBot(harness.db, {
      userId,
      name: "Pirate",
      instructions: "Always answer like a pirate. Trả lời bằng tiếng Việt.",
    });

    const body = await runAndCapture({ userId, botId: bot.id, text: "hello" });

    expect(body.instructions).toMatch(/^Always answer like a pirate. Trả lời bằng tiếng Việt.\n\n/);
    expect(body.messages).toEqual([expect.objectContaining({ role: "user", text: "hello" })]);
  });

  test("editing the instructions changes the system message of the next run", async () => {
    const userId = await makeActor();
    const bot = await createBot(harness.db, { userId, name: "Editable", instructions: "v1" });
    const threadId = crypto.randomUUID();

    await runAndCapture({ userId, botId: bot.id, threadId, text: "first" });
    await updateBot(harness.db, { botId: bot.id, userId, fields: { instructions: "v2" } });
    const body = await runAndCapture({ userId, botId: bot.id, threadId, text: "second" });

    expect(body.instructions).toMatch(/^v2\n\ntool_search/);
  });

  test("a bot with empty instructions still receives the server tool guidance", async () => {
    const userId = await makeActor();
    const bot = await createBot(harness.db, { userId, name: "Bare" });

    const body = await runAndCapture({ userId, botId: bot.id, text: "hello" });

    expect(body.instructions).toMatch(/^tool_search finds available/);
  });

  test("the default Assistant sends its seeded instructions", async () => {
    const userId = await makeActor();
    const assistant = await seedBot(harness.db, { userId });

    const body = await runAndCapture({ userId, botId: assistant.id });

    expect(body.instructions?.startsWith(SEED_BOT_INSTRUCTIONS + "\n\n")).toBe(true);
  });

  test("the run passes the configured model or leaves the choice to the provider", async () => {
    const userId = await makeActor();
    const withModel = await createBot(harness.db, {
      userId,
      name: "Custom model",
      modelId: "vendor/model-x",
    });
    const withoutModel = await createBot(harness.db, { userId, name: "Provider default" });

    expect((await runAndCapture({ userId, botId: withModel.id })).modelId).toBe("vendor/model-x");
    expect((await runAndCapture({ userId, botId: withoutModel.id })).modelId).toBeUndefined();

    await updateBot(harness.db, { botId: withModel.id, userId, fields: { modelId: null } });
    expect((await runAndCapture({ userId, botId: withModel.id })).modelId).toBeUndefined();
  });

  test("a thread created by a run belongs to the bot it was started with", async () => {
    const userId = await makeActor();
    const bot = await createBot(harness.db, { userId, name: "Owner of the thread" });
    const threadId = crypto.randomUUID();

    await runAndCapture({ userId, botId: bot.id, threadId });

    const thread = await getThreadForUser(harness.db, { threadId, userId });
    expect(thread?.botId).toBe(bot.id);
  });

  test("an archived bot cannot run (409) and nothing is created or sent", async () => {
    const userId = await makeActor();
    const bot = await createBot(harness.db, { userId, name: "Retired" });
    const threadId = crypto.randomUUID();
    await runAndCapture({ userId, botId: bot.id, threadId, text: "before archiving" });
    await archiveBot(harness.db, { botId: bot.id, userId });
    const requestsBefore = captured.length;

    const onExistingThread = await postRun(harness.app, {
      userId,
      botId: bot.id,
      body: runBody({ threadId, messages: [userMessage("after archiving")] }),
    });
    const newThreadId = crypto.randomUUID();
    const onNewThread = await postRun(harness.app, {
      userId,
      botId: bot.id,
      body: runBody({ threadId: newThreadId, messages: [userMessage("new thread")] }),
    });

    expect(onExistingThread.status).toBe(409);
    expect(await onExistingThread.json()).toEqual({ error: "bot_archived" });
    expect(onNewThread.status).toBe(409);
    expect(captured).toHaveLength(requestsBefore);
    expect(await getThreadForUser(harness.db, { threadId: newThreadId, userId })).toBeUndefined();
    // History of the archived bot's thread is still there: one user turn, one reply.
    const history = await loadMessages(harness.db, { threadId, userId });
    expect(history.map((row) => messageText(row.content))).toEqual(["before archiving", "ok"]);
  });

  test("a thread of bot X used with bot Y is rejected (409) and left untouched", async () => {
    const userId = await makeActor();
    const botX = await createBot(harness.db, { userId, name: "X" });
    const botY = await createBot(harness.db, { userId, name: "Y" });
    const threadId = crypto.randomUUID();
    await runAndCapture({ userId, botId: botX.id, threadId, text: "for X" });
    const runBefore = await getLatestRunForThread(harness.db, { threadId });
    const requestsBefore = captured.length;

    const response = await postRun(harness.app, {
      userId,
      botId: botY.id,
      body: runBody({ threadId, messages: [userMessage("for Y")] }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "thread_bot_mismatch" });
    expect(captured).toHaveLength(requestsBefore);
    expect(await countMessages(harness.db, { threadId })).toBe(2);
    expect((await getLatestRunForThread(harness.db, { threadId }))?.id).toBe(runBefore?.id);
    expect((await getThreadForUser(harness.db, { threadId, userId }))?.botId).toBe(botX.id);
  });

  test("user B cannot run user A's thread through B's own bot (404, thread untouched)", async () => {
    const userA = await makeActor();
    const userB = await makeActor();
    const botA = await seedBot(harness.db, { userId: userA });
    const botB = await seedBot(harness.db, { userId: userB });
    const threadId = crypto.randomUUID();
    await runAndCapture({ userId: userA, botId: botA.id, threadId, text: "A's secret" });
    const requestsBefore = captured.length;

    const response = await postRun(harness.app, {
      userId: userB,
      botId: botB.id,
      body: runBody({ threadId, messages: [userMessage("intrude")] }),
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
    expect(captured).toHaveLength(requestsBefore);
    expect(await countMessages(harness.db, { threadId })).toBe(2);
    expect(await loadMessages(harness.db, { threadId, userId: userB })).toEqual([]);
    expect((await getThreadForUser(harness.db, { threadId, userId: userA }))?.botId).toBe(botA.id);
  });

  test("a bot id that is not a uuid is 404, not a server error", async () => {
    const userId = await makeActor();
    for (const botId of ["echo", "llm", "not-a-uuid"]) {
      const response = await postRun(harness.app, {
        userId,
        botId,
        body: runBody({ threadId: crypto.randomUUID(), messages: [userMessage("hi")] }),
      });
      expect(response.status).toBe(404);
    }
  });
});
