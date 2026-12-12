import type { BaseEvent } from "@ag-ui/core";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  type DatabaseHandle,
  type Thread,
  createDb,
  createThread,
  deleteUsersByIds,
  getLatestRunForThread,
  loadThreadEvents,
} from "@ownbot/db";
import { type AgentRuntime, type RunInput } from "@ownbot/runner/executor/agent-runtime.ts";
import { type EventPipelineConfig } from "@ownbot/runner/executor/event-pipeline.ts";
import { type EventSink, framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { startRun } from "@ownbot/runner/executor/run-executor.ts";
import { toWireEvent } from "@ownbot/runner/agui/event-log.ts";
import { seedActor } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * A listener attached to a running run at any point gets the run from
 * RUN_STARTED once, with no gap and no duplicate, against real event-log writes (checkpoints, caps
 * forcing batches in flight, boundaries).
 */

const enabled = process.env.VERIFY_DATABASE === "1";

/** Frames folded the way a client reads them: the text of each message, and every other frame in order. */
function fold(frames: readonly BaseEvent[]): { text: Record<string, string>; others: string[] } {
  const text: Record<string, string> = {};
  const others: string[] = [];
  for (const frame of frames) {
    if (frame.type === "TEXT_MESSAGE_CONTENT") {
      const { messageId, delta } = frame as BaseEvent & { messageId: string; delta: string };
      text[messageId] = (text[messageId] ?? "") + delta;
    } else {
      // Timestamps are not part of what is compared.
      const { timestamp: _timestamp, ...rest } = frame as BaseEvent & { timestamp?: number };
      others.push(JSON.stringify(rest));
    }
  }
  return { text, others };
}

async function collect(frames: AsyncIterable<BaseEvent>): Promise<BaseEvent[]> {
  const out: BaseEvent[] = [];
  for await (const frame of frames) out.push(frame);
  return out;
}

type Op = { kind: "message" } | { kind: "delta"; text: string } | { kind: "pause"; ms: number } | { kind: "attach" };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 1, arbitrary: fc.constant({ kind: "message" as const }) },
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("delta" as const), text: fc.string({ minLength: 1, maxLength: 4 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("pause" as const), ms: fc.integer({ min: 0, max: 6 }) }) },
  { weight: 2, arbitrary: fc.constant({ kind: "attach" as const }) },
);

describe.skipIf(!enabled)("run registry (Postgres)", () => {
  let handle: DatabaseHandle;
  const actors: string[] = [];

  beforeAll(() => {
    handle = createDb();
  });

  afterAll(async () => {
    if (!handle) return;
    await deleteUsersByIds(handle.db, actors);
    await handle.close();
  });

  async function newThread(): Promise<{ userId: string; thread: Thread; bot: Awaited<ReturnType<typeof seedBot>> }> {
    const userId = await seedActor(handle.db);
    actors.push(userId);
    const bot = await seedBot(handle.db, { userId });
    const thread = await createThread(handle.db, { userId, botId: bot.id });
    return { userId, thread, bot };
  }

  function scripted(script: (input: RunInput, events: EventSink) => Promise<void>): AgentRuntime {
    return framesOf({ run: script });
  }

  test("a listener attached at any point folds to what the first listener got and to the stored log", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(opArb, { minLength: 1, maxLength: 24 }),
        fc.record({
          checkpointMs: fc.constantFrom(0, 5),
          batchMaxFrames: fc.integer({ min: 1, max: 4 }),
          batchMaxBytes: fc.constant(64 * 1024),
        }),
        async (ops, eventPipeline: EventPipelineConfig) => {
          const { userId, thread, bot } = await newThread();
          const runs = new RunRegistry({ db: handle.db });
          const views: Array<Promise<BaseEvent[]>> = [];
          const runtime = scripted(async (input, events) => {
            const { threadId, runId } = input;
            let messageId: string | null = null;
            const open = async (): Promise<string> => {
              if (messageId) await events({ type: "thread.message.ended", payload: { threadId, runId, messageId } });
              messageId = crypto.randomUUID();
              await events({ type: "thread.message.created", payload: { threadId, runId, messageId, role: "assistant" } });
              return messageId;
            };
            for (const op of ops) {
              switch (op.kind) {
                case "message":
                  await open();
                  break;
                case "delta":
                  await events({ type: "thread.progress", payload: { threadId, runId, messageId: messageId ?? (await open()), delta: op.text } });
                  break;
                case "pause":
                  await new Promise((resolve) => setTimeout(resolve, op.ms));
                  break;
                case "attach":
                  views.push(collect(runs.attach(threadId, userId)!.frames));
                  break;
              }
            }
            if (messageId) await events({ type: "thread.message.ended", payload: { threadId, runId, messageId } });
            await events({ type: "run.completed", payload: { threadId, runId } });
          });
          const runId = crypto.randomUUID();
          await startRun(
            { db: handle.db, runtime, runs, eventPipeline },
            { actorId: userId, bot, thread, runId, userMessages: [{ id: crypto.randomUUID(), text: "hi" }] },
          );
          const reference = collect(runs.attach(thread.id, userId)!.frames);
          await runs.drain();

          expect((await getLatestRunForThread(handle.db, { threadId: thread.id }))?.status).toBe("completed");
          const stored = (await loadThreadEvents(handle.db, { threadId: thread.id, userId }))
            .filter((row) => row.runId === runId)
            .flatMap((row) => toWireEvent(row) ?? []);
          const expected = fold(await reference);
          expect(expected.others[0]).toContain("RUN_STARTED");
          expect(expected.others.at(-1)).toContain("RUN_FINISHED");
          expect(fold(stored)).toEqual(expected);
          for (const view of await Promise.all(views)) expect(fold(view)).toEqual(expected);
        },
      ),
      { numRuns: 25 },
    );
  }, 120_000);

  test("only the thread's owner attaches; after the run there is nothing to attach to", async () => {
    const { userId, thread, bot } = await newThread();
    const other = await seedActor(handle.db);
    actors.push(other);
    const runs = new RunRegistry({ db: handle.db });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const runtime = scripted(async (input, events) => {
      await held;
      await events({ type: "run.completed", payload: { threadId: input.threadId, runId: input.runId } });
    });
    await startRun({ db: handle.db, runtime, runs }, { actorId: userId, bot, thread, runId: crypto.randomUUID(), userMessages: [] });
    expect(runs.isRunning(thread.id)).toBe(true);
    expect(runs.attach(thread.id, other)).toBeNull();
    const mine = runs.attach(thread.id, userId)!;
    release();
    expect((await collect(mine.frames)).map((frame) => frame.type)).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
    await runs.drain();
    expect(runs.isRunning(thread.id)).toBe(false);
    expect(runs.attach(thread.id, userId)).toBeNull();
  });

  test("a listener too far behind is dropped; the run still completes", async () => {
    const { userId, thread, bot } = await newThread();
    const runs = new RunRegistry({ db: handle.db, listenerQueueMax: 3 });
    const runtime = scripted(async (input, events) => {
      const { threadId, runId } = input;
      const messageId = crypto.randomUUID();
      await events({ type: "thread.message.created", payload: { threadId, runId, messageId, role: "assistant" } });
      for (let index = 0; index < 10; index += 1) {
        await events({ type: "thread.progress", payload: { threadId, runId, messageId, delta: String(index) } });
      }
      await events({ type: "run.completed", payload: { threadId, runId } });
    });
    await startRun({ db: handle.db, runtime, runs }, { actorId: userId, bot, thread, runId: crypto.randomUUID(), userMessages: [] });
    const slow = runs.attach(thread.id, userId)!;
    await runs.drain();
    const frames = await collect(slow.frames);
    expect(frames.length).toBeLessThan(5);
    expect(frames.map((frame) => frame.type)).not.toContain("RUN_FINISHED");
    expect((await getLatestRunForThread(handle.db, { threadId: thread.id }))?.status).toBe("completed");
  });

  test("returning the frames detaches at once, even while the reader waits for the next frame", async () => {
    const { userId, thread, bot } = await newThread();
    const runs = new RunRegistry({ db: handle.db });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const runtime = scripted(async (input, events) => {
      await held;
      await events({ type: "run.completed", payload: { threadId: input.threadId, runId: input.runId } });
    });
    await startRun({ db: handle.db, runtime, runs }, { actorId: userId, bot, thread, runId: crypto.randomUUID(), userMessages: [] });
    const { frames } = runs.attach(thread.id, userId)!;
    expect((await frames.next()).value).toMatchObject({ type: "RUN_STARTED" });
    const waiting = frames.next();
    await frames.return!();
    expect(await waiting).toEqual({ done: true, value: undefined });
    expect(runs.isRunning(thread.id)).toBe(true);
    release();
    await runs.drain();
    expect((await getLatestRunForThread(handle.db, { threadId: thread.id }))?.status).toBe("completed");
  });
});
