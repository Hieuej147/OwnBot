import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { BaseEvent } from "@ag-ui/core";
import { verifyEvents } from "@ag-ui/client";
import { from, lastValueFrom, toArray } from "rxjs";
import { INTERNAL_RUN_ERROR_MESSAGE, type InternalEvent } from "@ownbot/contracts";
import { compareProjection } from "@ownbot/core";
import {
  type Bot,
  type Db,
  createThread,
  deleteUsersByIds,
  finishRun,
  getLatestRunForThread,
  loadMessages,
  loadThreadEvents,
} from "@ownbot/db";
import { type EventPipelineConfig } from "@ownbot/runner/executor/event-pipeline.ts";
import { type EventSink, framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { type RunInput } from "@ownbot/runner/executor/agent-runtime.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { executeRun, messageText } from "@ownbot/runner/executor/run-executor.ts";
import { type AgentHarness, createAgentHarness, postRun, readSseEvents, runBody, seedActor } from "./harness.ts";
import { type ScriptedTurns, scriptTurns } from "../fixtures/scripted-turns.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * The executor emits deltas immediately and stores them in coalesced checkpoint batches. A failed
 * write ends the run with RUN_ERROR internal. If another writer settles the run, the executor
 * stops writing. U+0000 is sent and stored as U+FFFD.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

/** A short checkpoint so tests can wait one out. */
const FAST: EventPipelineConfig = { checkpointMs: 20, batchMaxBytes: 64 * 1024, batchMaxFrames: 512 };
const CHECKPOINT_WAIT_MS = 150;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const ids = (input: RunInput) => ({ threadId: input.threadId, runId: input.runId });
const progress = (input: RunInput, delta: string): InternalEvent => ({
  type: "thread.progress",
  payload: { ...ids(input), messageId: "a1", delta },
});

/**
 * `db` whose transactions fail while `failures` is above zero (one failure each), counting them.
 * Everything else goes to the real database.
 */
function flakyDb(db: Db): { db: Db; failNext: (count: number) => void } {
  let failures = 0;
  const proxy = new Proxy(db, {
    get(target, property) {
      if (property === "transaction") {
        return (...args: Parameters<Db["transaction"]>) => {
          if (failures > 0) {
            failures -= 1;
            return Promise.reject(new Error("injected transaction failure"));
          }
          return target.transaction(...args);
        };
      }
      return Reflect.get(target, property, target);
    },
  });
  return { db: proxy, failNext: (count) => (failures = count) };
}

describe.skipIf(!enabled)("event pipeline (executor, Postgres)", () => {
  let harness: AgentHarness;
  const emulators: ScriptedTurns[] = [];
  let userId: string;
  let bot: Bot;

  beforeAll(async () => {
    harness = createAgentHarness();
    userId = await seedActor(harness.db);
    bot = await seedBot(harness.db, { userId });
  });

  afterAll(async () => {
    for (const emulator of emulators) await emulator.stop();
    if (!harness) return;
    await deleteUsersByIds(harness.db, [userId]);
    await harness.handle.close();
  });

  /** Runs `script` through executeRun on a new thread; returns what was sent and stored. */
  async function run(
    script: (input: RunInput, events: EventSink) => Promise<void>,
    options: { db?: Db; eventPipeline?: EventPipelineConfig } = {},
  ) {
    const thread = await createThread(harness.db, { userId, botId: bot.id });
    const sent: BaseEvent[] = [];
    for await (const frame of executeRun(
      { db: options.db ?? harness.db, runtime: framesOf({ run: script }), eventPipeline: options.eventPipeline ?? FAST },
      { actorId: userId, bot, thread, runId: crypto.randomUUID(), userMessages: [{ id: crypto.randomUUID(), text: "hỏi" }] },
    )) {
      sent.push(frame);
    }
    const stored = await loadThreadEvents(harness.db, { threadId: thread.id, userId });
    const rows = await loadMessages(harness.db, { threadId: thread.id, userId });
    const status = (await getLatestRunForThread(harness.db, { threadId: thread.id }))?.status;
    return { threadId: thread.id, sent, stored, rows, status, projection: compareProjection(stored, rows) };
  }

  const types = (frames: ReadonlyArray<{ type: string }>) => frames.map((frame) => frame.type);
  const assistantText = (rows: ReadonlyArray<{ id: string; content: unknown }>) =>
    messageText(rows.find((row) => row.id === "a1")?.content);

  test.each(["start", "end"] as const)("reasoning %s write failure verifies after dropping the failed batch", async (phase) => {
    const flaky = flakyDb(harness.db);
    const result = await run(async (input, emit) => {
      if (phase === "start") flaky.failNext(2);
      await emit({ type: "reasoning", payload: { ...ids(input), phase: "start", id: "r" } });
      if (phase === "end") {
        await emit({ type: "reasoning", payload: { ...ids(input), phase: "delta", id: "r", delta: "thought" } });
        flaky.failNext(2);
        await emit({ type: "reasoning", payload: { ...ids(input), phase: "end", id: "r" } });
      }
    }, { db: flaky.db, eventPipeline: { checkpointMs: 0, batchMaxBytes: 65536, batchMaxFrames: 512 } });
    expect(result.status).toBe("failed");
    const replay = result.stored.filter((f) => !f.type.startsWith("ownbot.")).map((f) => f.payload as BaseEvent);
    for (const frames of [result.sent, replay]) expect(await lastValueFrom(from(frames).pipe(verifyEvents(), toArray()))).toHaveLength(frames.length);
    expect(result.sent.filter((f) => f.type === "REASONING_MESSAGE_END")).toHaveLength(phase === "end" ? 1 : 0);
  });

  test("a checkpoint makes the partial reply durable mid-run; deltas reach the client at once", async () => {
    let midRun: string | undefined;
    const { sent, stored, rows, status, projection, threadId } = await run(async (input, events) => {
      await events({ type: "thread.message.created", payload: { ...ids(input), messageId: "a1", role: "assistant" } });
      await events(progress(input, "Xin "));
      await events(progress(input, "chào"));
      await sleep(CHECKPOINT_WAIT_MS);
      midRun = assistantText(await loadMessages(harness.db, { threadId: input.threadId, userId }));
      await events(progress(input, " 😀"));
      await events({ type: "run.completed", payload: ids(input) });
    });

    expect(midRun).toBe("Xin chào");
    expect(status).toBe("completed");
    expect(sent.filter((frame) => frame.type === "TEXT_MESSAGE_CONTENT").map((frame) => frame.delta)).toEqual([
      "Xin ",
      "chào",
      " 😀",
    ]);
    expect(stored.filter((row) => row.type === "TEXT_MESSAGE_CONTENT").map((row) => row.payload)).toEqual([
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Xin chào" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: " 😀" },
    ]);
    expect(stored.map((row) => row.seq)).toEqual(stored.map((_, index) => index + 1));
    expect(assistantText(rows)).toBe("Xin chào 😀");
    expect(projection.problems).toEqual([]);
    expect(threadId).toBeDefined();
  });

  test.each([
    {
      name: "a failed checkpoint: RUN_ERROR internal written with the batch",
      failures: 1,
      storedTypes: ["TEXT_MESSAGE_START", "ownbot.message.linked", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_ERROR"],
      text: "ab",
      status: "failed",
    },
    {
      name: "the batch cannot be written either: RUN_ERROR internal without it",
      failures: 2,
      storedTypes: ["TEXT_MESSAGE_START", "ownbot.message.linked", "TEXT_MESSAGE_END", "RUN_ERROR"],
      text: "",
      status: "failed",
    },
    {
      name: "nothing can be written: no terminal, the run stays running for the startup sweep",
      failures: 3,
      storedTypes: ["TEXT_MESSAGE_START", "ownbot.message.linked"],
      text: "",
      status: "running",
    },
  ])("H5 — $name", async ({ failures, storedTypes, text, status }) => {
    const flaky = flakyDb(harness.db);
    let abortedAfterHalt: boolean | undefined;
    const logs = captureLogs();
    try {
      const result = await run(
        async (input, events) => {
          await events({ type: "thread.message.created", payload: { ...ids(input), messageId: "a1", role: "assistant" } });
          flaky.failNext(failures);
          await events(progress(input, "a"));
          await events(progress(input, "b"));
          await sleep(CHECKPOINT_WAIT_MS);
          abortedAfterHalt = input.signal?.aborted;
          // The producer was stopped: what it still pushes is dropped.
          await events(progress(input, "late"));
          await events({ type: "run.completed", payload: ids(input) });
        },
        { db: flaky.db },
      );

      expect(abortedAfterHalt).toBe(true);
      expect(result.status).toBe(status);
      expect(types(result.stored).slice(2)).toEqual(storedTypes);
      expect(assistantText(result.rows)).toBe(text);
      expect(result.projection.problems).toEqual([]);
      expect(result.sent.filter((frame) => frame.type === "TEXT_MESSAGE_CONTENT").map((frame) => frame.delta)).toEqual([
        "a",
        "b",
      ]);
      const lines = logs.events;
      expect(lines).toContainEqual(expect.objectContaining({ event: "run.internal_error", message: "injected transaction failure" }));
      if (status === "failed") {
        expect(result.sent.at(-1)).toEqual({ type: "RUN_ERROR", message: INTERNAL_RUN_ERROR_MESSAGE, code: "internal" });
        expect(result.stored.at(-1)?.payload).toEqual({ type: "RUN_ERROR", message: INTERNAL_RUN_ERROR_MESSAGE, code: "internal" });
      } else {
        expect(types(result.sent)).not.toContain("RUN_ERROR");
        expect(lines).toContainEqual(expect.objectContaining({ event: "run.terminal_write_failed", errorName: "Error" }));
      }
    } finally {
      logs.restore();
    }
  });

  test("a run settled by another writer is fenced: its batch is dropped and its runtime stopped", async () => {
    let abortedAfterFence: boolean | undefined;
    const logs = captureLogs();
    try {
      const result = await run(async (input, events) => {
        await events({ type: "thread.message.created", payload: { ...ids(input), messageId: "a1", role: "assistant" } });
        // Another writer (a Stop endpoint) settles the run before the checkpoint.
        await finishRun(harness.db, {
          threadId: input.threadId,
          userId,
          runId: input.runId,
          from: ["running"],
          to: "cancelled",
          finishedAt: new Date(),
          events: [{ runId: input.runId, type: "RUN_ERROR", payload: { type: "RUN_ERROR", message: "stopped", code: "cancelled" } }],
        });
        await events(progress(input, "a"));
        await sleep(CHECKPOINT_WAIT_MS);
        abortedAfterFence = input.signal?.aborted;
        await events(progress(input, "late"));
        await events({ type: "run.completed", payload: ids(input) });
      });

      expect(abortedAfterFence).toBe(true);
      expect(result.status).toBe("cancelled");
      expect(types(result.stored).slice(2)).toEqual(["TEXT_MESSAGE_START", "ownbot.message.linked", "RUN_ERROR"]);
      expect(types(result.sent)).toEqual(["RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT"]);
      const lines = logs.events;
      expect(lines).toContainEqual(expect.objectContaining({ event: "run.fenced", current: "cancelled" }));
    } finally {
      logs.restore();
    }
  });

  test("an LLM delta with U+0000 streams; sent and stored as U+FFFD, the run completes", async () => {
    const emulator = scriptTurns([
      { response: { kind: "stream", chunks: ["Xin\u0000 ", "chào\u0000"], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } } },
    ]);
    emulators.push(emulator);
    const llm = createAgentHarness({
      runtime: framesOf(emulator.runtime({ model: "emulator",
        timeoutMs: 5000, })),
    });
    try {
      const threadId = crypto.randomUUID();
      const response = await postRun(llm.app, {
        userId,
        body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "hi" }] }),
      });
      const sent = await readSseEvents(response);

      expect(sent.at(-1)?.type).toBe("RUN_FINISHED");
      const joined = sent.filter((frame) => frame.type === "TEXT_MESSAGE_CONTENT").map((frame) => frame.delta).join("");
      expect(joined).toBe("Xin� chào�");
      expect((await getLatestRunForThread(llm.db, { threadId }))?.status).toBe("completed");
      const rows = await loadMessages(llm.db, { threadId, userId });
      expect(messageText(rows.find((row) => row.role === "assistant")?.content)).toBe("Xin� chào�");
      const stored = await loadThreadEvents(llm.db, { threadId, userId });
      expect(JSON.stringify(stored)).not.toContain("\\u0000");
      expect(compareProjection(stored, rows).problems).toEqual([]);
    } finally {
      await llm.handle.close();
    }
  });
});
