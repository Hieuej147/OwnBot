import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { compareProjection, projectMessages } from "@ownbot/core";
import {
  deleteUsersByIds,
  getThreadForUser,
  loadMessages,
  loadThreadEvents,
  schema,
} from "@ownbot/db";
import { type EventSink, framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { type RunInput } from "@ownbot/runner/executor/agent-runtime.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { executeRun, messageText } from "@ownbot/runner/executor/run-executor.ts";
import {
  type AgentHarness,
  type RuntimeScript,
  createAgentHarness,
  postRun,
  readSseEvents,
  runBody,
  scriptedRuntime,
  seedActor,
} from "./harness.ts";
import { scriptTurns } from "../fixtures/scripted-turns.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * projectMessages rebuilds the messages table from the event log. Compared in
 * memory after each scenario; no messages row is ever deleted (message_reactions cascade from it).
 */

const enabled = process.env.VERIFY_DATABASE === "1";

const ids = (input: RunInput) => ({ threadId: input.threadId, runId: input.runId });

async function reply(input: RunInput, events: EventSink, messageId: string, deltas: string[]) {
  await events({ type: "run.started", payload: ids(input) });
  await events({ type: "thread.message.created", payload: { ...ids(input), messageId, role: "assistant" } });
  for (const delta of deltas) {
    await events({ type: "thread.progress", payload: { ...ids(input), messageId, delta } });
  }
}

const SCENARIOS: Array<{ name: string; userMessages: string[]; script: RuntimeScript }> = [
  {
    name: "completed",
    userMessages: ["u1"],
    script: async (input, events) => {
      await reply(input, events, "a1", ["Hel", "lo"]);
      await events({ type: "run.completed", payload: ids(input) });
    },
  },
  {
    name: "provider failure mid-reply",
    userMessages: ["u2"],
    script: async (input, events) => {
      await reply(input, events, "a2", ["partial"]);
      throw new Error("provider error: 500 server error");
    },
  },
  {
    name: "internal failure before anything",
    userMessages: ["u3"],
    script: async () => {
      throw new Error("boom");
    },
  },
  {
    name: "cancelled before the first token",
    userMessages: ["u4"],
    script: async (input, events) => {
      await events({ type: "run.started", payload: ids(input) });
      await events({ type: "run.cancelled", payload: ids(input) });
    },
  },
  {
    name: "cancelled mid-stream",
    userMessages: ["u5"],
    script: async (input, events) => {
      await reply(input, events, "a5", ["par"]);
      await events({ type: "run.cancelled", payload: ids(input) });
    },
  },
  {
    name: "replayed user id",
    userMessages: ["u1"],
    script: async (input, events) => {
      await reply(input, events, "a6", ["again"]);
      await events({ type: "run.completed", payload: ids(input) });
    },
  },
  {
    name: "fallback: no terminal event",
    userMessages: ["u7"],
    script: async (input, events) => {
      await reply(input, events, "a7", ["dangling"]);
    },
  },
  {
    name: "delta without thread.message.created",
    userMessages: ["u8"],
    script: async (input, events) => {
      await events({ type: "run.started", payload: ids(input) });
      await events({ type: "thread.progress", payload: { ...ids(input), messageId: "a8", delta: "x" } });
      await events({ type: "thread.progress", payload: { ...ids(input), messageId: "a8", delta: "y" } });
      await events({ type: "run.completed", payload: ids(input) });
    },
  },
  {
    name: "two new user messages in one run",
    userMessages: ["u9", "u10"],
    script: async (input, events) => {
      await reply(input, events, "a9", ["both"]);
      await events({ type: "run.completed", payload: ids(input) });
    },
  },
  {
    name: "a second terminal and a late delta",
    userMessages: ["u11"],
    script: async (input, events) => {
      await reply(input, events, "a11", ["done"]);
      await events({ type: "run.completed", payload: ids(input) });
      await events({ type: "thread.progress", payload: { ...ids(input), messageId: "a11", delta: "late" } });
      await events({ type: "run.cancelled", payload: ids(input) });
    },
  },
];

describe.skipIf(!enabled)("projectMessages rebuilds messages from the event log", () => {
  let harness: AgentHarness;
  const scripted = scriptedRuntime();
  const actors: string[] = [];

  beforeAll(() => {
    harness = createAgentHarness({ runtime: scripted.runtime });
  });

  afterAll(async () => {
    if (!harness) return;
    if (actors.length > 0) await deleteUsersByIds(harness.db, actors);
    await harness.handle.close();
  });

  async function newActor(): Promise<string> {
    const id = await seedActor(harness.db);
    actors.push(id);
    return id;
  }

  /** (id, role, text, run_id, parent_id) in read order: from the log, and from messages. */
  async function bothSides(threadId: string, userId: string) {
    const projected = projectMessages(await loadThreadEvents(harness.db, { threadId, userId })).map((message) => ({
      id: message.id,
      role: message.role,
      text: message.text,
      runId: message.runId,
      parentId: message.parentId,
    }));
    const stored = (await loadMessages(harness.db, { threadId, userId })).map((row) => ({
      id: row.id,
      role: row.role,
      text: messageText(row.content),
      runId: row.runId,
      parentId: row.parentId,
    }));
    return { projected, stored };
  }

  test("after every scenario, run after run on one thread", async () => {
    const userId = await newActor();
    const threadId = crypto.randomUUID();
    for (const scenario of SCENARIOS) {
      scripted.next(scenario.script);
      const response = await postRun(harness.app, {
        userId,
        body: runBody({
          threadId,
          messages: scenario.userMessages.map((id) => ({ id, role: "user", content: `text of ${id}` })),
        }),
      });
      await readSseEvents(response);

      const { projected, stored } = await bothSides(threadId, userId);
      expect(projected, scenario.name).toEqual(stored);
    }

    const { stored } = await bothSides(threadId, userId);
    expect(stored.map((row) => row.id)).toEqual([
      "u1", "a1", "u2", "a2", "u3", "u4", "u5", "a5", "a6", "u7", "a7", "u8", "a8", "u9", "u10", "a9", "u11", "a11",
    ]);
    expect(stored.find((row) => row.id === "a11")?.text).toBe("done");
  });

  test("the LLM runtime, completed and stopped mid-stream", async () => {
    const emulator = scriptTurns([
      { response: { kind: "stream", chunks: ["Avast", " ye!"] } },
      { response: { kind: "stream", chunks: ["a", "b", "c"], delayMs: 200 } },
    ]);
    const runtime = framesOf(emulator.runtime({ model: "emulator",
      timeoutMs: 5000, }));
    const llm = createAgentHarness({ runtime });
    try {
      const userId = await newActor();
      const threadId = crypto.randomUUID();
      await readSseEvents(
        await postRun(llm.app, {
          userId,
          body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "sing" }] }),
        }),
      );
      const completed = await bothSides(threadId, userId);
      expect(completed.projected).toEqual(completed.stored);

      const bot = await seedBot(llm.db, { userId });
      const thread = await getThreadForUser(llm.db, { threadId, userId });
      const runs = new RunRegistry({ db: llm.db });
      const runId = crypto.randomUUID();
      const iterator = executeRun(
        { db: llm.db, runtime, runs },
        {
          actorId: userId,
          bot,
          thread: thread!,
          runId,
          userMessages: [{ id: crypto.randomUUID(), text: "again" }],
        },
      )[Symbol.asyncIterator]();
      while ((await iterator.next()).value?.type !== "TEXT_MESSAGE_CONTENT") {
        // RUN_STARTED, TEXT_MESSAGE_START
      }
      expect(runs.stop({ threadId, runId, reason: "stop" })).toBe("stopping");
      while (!(await iterator.next()).done) {
        // drain
      }

      const { projected, stored } = await bothSides(threadId, userId);
      expect(projected).toEqual(stored);
      expect(stored.map((row) => [row.role, row.text])).toEqual([
        ["user", "sing"],
        ["assistant", "Avast ye!"],
        ["user", "again"],
        ["assistant", "a"],
      ]);
    } finally {
      await llm.handle.close();
      await emulator.stop();
    }
  });

  test("a thread logged in the legacy vocabulary first, then in AG-UI", async () => {
    const userId = await newActor();
    const threadId = crypto.randomUUID();
    const bot = await seedBot(harness.db, { userId });
    const legacyRun = crypto.randomUUID();
    const before = (seconds: number) => new Date(Date.now() - 60_000 + seconds * 1000);

    // Simulate legacy rows with no user-message event or thread.message.created event. Only the
    // backfill migration supplied their tree.
    await harness.db.insert(schema.threads).values({ id: threadId, userId, botId: bot.id });
    await harness.db.insert(schema.runs).values({ threadId, id: legacyRun, status: "completed" });
    await harness.db.insert(schema.messages).values([
      { threadId, id: "old-u", role: "user", content: { text: "old question" }, createdAt: before(0) },
      {
        threadId,
        id: "old-a",
        parentId: "old-u",
        role: "assistant",
        content: { text: "old answer" },
        runId: legacyRun,
        createdAt: before(1),
      },
    ]);
    await harness.db
      .update(schema.threads)
      .set({ headMessageId: "old-a" })
      .where(eq(schema.threads.id, threadId));
    const legacy = (seq: number, type: string, payload: object) => ({
      threadId,
      runId: legacyRun,
      seq,
      type,
      payload: { threadId, runId: legacyRun, ...payload },
      createdAt: before(seq),
    });
    await harness.db.insert(schema.events).values([
      legacy(1, "run.started", {}),
      legacy(2, "thread.progress", { messageId: "old-a", delta: "old " }),
      legacy(3, "thread.progress", { messageId: "old-a", delta: "answer" }),
      legacy(4, "run.completed", {}),
    ]);

    scripted.next(async (input, events) => {
      await reply(input, events, "new-a", ["new answer"]);
      await events({ type: "run.completed", payload: ids(input) });
    });
    await readSseEvents(
      await postRun(harness.app, {
        userId,
        body: runBody({ threadId, messages: [{ id: "new-u", role: "user", content: "new question" }] }),
      }),
    );

    const events = await loadThreadEvents(harness.db, { threadId, userId });
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
    const { projected, stored } = await bothSides(threadId, userId);
    // The legacy user message was never logged; the legacy parent came from the backfill.
    expect(projected).toEqual([
      { ...stored[1]!, parentId: null },
      stored[2]!,
      stored[3]!,
    ]);
    expect(stored.map((row) => [row.id, row.parentId])).toEqual([
      ["old-u", null],
      ["old-a", "old-u"],
      ["new-u", "old-a"],
      ["new-a", "new-u"],
    ]);

    const rows = await loadMessages(harness.db, { threadId, userId });
    const comparison = compareProjection(events, rows);
    expect(comparison).toEqual({
      problems: [],
      compared: 3,
      skippedLegacyUsers: 1,
      hasLegacyEvents: true,
      hasAgUiEvents: true,
    });
  });
});
