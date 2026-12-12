import { type ScriptedTurns, scriptTurns } from "../fixtures/scripted-turns.ts";
import type { BaseEvent } from "@ag-ui/core";
import fc from "fast-check";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  createRun,
  createThread,
  deleteUsersByIds,
  events,
  getLatestRunForThread,
  loadMessages,
  usageRecords,
} from "@ownbot/db";
import { messageText } from "@ownbot/runner/executor/run-executor.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import {
  type AgentHarness,
  createAgentHarness,
  postRun,
  readSseEvents,
  runBody,
  scriptedRuntime,
  seedActor,
  sseEvents,
} from "./index.ts";
import { asUser } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * POST /api/threads/:threadId/runs/:runId/stop. Only the thread's owner
 * stops a run; 202 means the stop was sent; the run writes its own terminal, exactly one.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
const usage = { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 };

describe.skipIf(!enabled)("stop a run (Postgres)", () => {
  let scripted: ReturnType<typeof scriptedRuntime>;
  let harness: AgentHarness;
  let llm: AgentHarness;
  let emulator: ScriptedTurns;
  const actors: string[] = [];

  beforeAll(async () => {
    scripted = scriptedRuntime();
    harness = createAgentHarness({ runtime: scripted.runtime });
    emulator = scriptTurns(
      Array.from({ length: 60 }, (_, index) => ({
        response: {
          kind: "stream" as const,
          chunks: ["a", "b", "c", "d", "e", "f"],
          // The first runs hold between chunks so a stop lands mid-stream; the race runs do not.
          delayMs: index < 4 ? 300 : 2,
          usage,
        },
      })),
    );
    llm = createAgentHarness({
      runtime: framesOf(emulator.runtime({ model: "emulator",
        timeoutMs: 5000, })),
    });
  });

  afterAll(async () => {
    await harness?.runs.drain();
    await llm?.runs.drain();
    if (harness) await deleteUsersByIds(harness.db, actors);
    await harness?.handle.close();
    await llm?.handle.close();
    await emulator?.stop();
  });

  async function makeActor(): Promise<string> {
    const id = await seedActor(harness.db);
    actors.push(id);
    return id;
  }

  const stop = (app: AgentHarness["app"], userId: string, threadId: string, runId: string) =>
    app.request(`/api/threads/${threadId}/runs/${runId}/stop`, { method: "POST", headers: { ...asUser(userId) } });

  function say(app: AgentHarness["app"], userId: string, threadId: string, runId: string) {
    return postRun(app, {
      userId,
      body: runBody({ threadId, runId, messages: [{ id: crypto.randomUUID(), role: "user", content: "hi" }] }),
    });
  }

  /** A scripted run that holds until `release`, then ends cancelled when it was stopped, else completed. */
  // `started` resolves once the runtime runs: a stop sent earlier ends the run before its runtime.
  function heldRun(): { release: () => void; started: Promise<void> } {
    let release!: () => void;
    let begin!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (begin = resolve));
    scripted.next(async (input, emit) => {
      begin();
      await held;
      const { threadId, runId } = input;
      if (input.signal?.aborted) await emit({ type: "run.cancelled", payload: { threadId, runId, message: "cancelled by user" } });
      else await emit({ type: "run.completed", payload: { threadId, runId } });
    });
    return { release, started };
  }

  test("the owner stops a run mid-stream: 202, the stream ends RUN_ERROR cancelled, partial text and a usage row are kept", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const response = await say(llm.app, userId, threadId, runId);
    expect(response.status).toBe(200);

    const frames: BaseEvent[] = [];
    for await (const frame of sseEvents(response)) {
      frames.push(frame);
      if (frame.type === "TEXT_MESSAGE_CONTENT" && frames.filter((f) => f.type === "TEXT_MESSAGE_CONTENT").length === 1) {
        const stopped = await stop(llm.app, userId, threadId, runId);
        expect(stopped.status).toBe(202);
        expect(await stopped.json()).toEqual({ status: "stopping" });
      }
    }
    expect(frames.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "cancelled" });
    await llm.runs.drain();
    expect((await getLatestRunForThread(llm.db, { threadId }))?.status).toBe("cancelled");
    const reply = (await loadMessages(llm.db, { threadId, userId })).find((message) => message.role === "assistant");
    const text = messageText(reply?.content);
    expect(text.length).toBeGreaterThan(0);
    expect("abcdef".startsWith(text) && text !== "abcdef").toBe(true);
    const rows = await llm.db.select().from(usageRecords).where(and(eq(usageRecords.userId, userId), eq(usageRecords.runId, runId)));
    expect(rows).toHaveLength(1);
  });

  test("another user, an unknown run, the wrong thread and malformed ids are all 404; nothing is stopped", async () => {
    const userId = await makeActor();
    const other = await makeActor();
    const bot = await seedBot(harness.db, { userId });
    const elsewhere = await createThread(harness.db, { userId, botId: bot.id });
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const { release, started } = heldRun();
    const response = await say(harness.app, userId, threadId, runId);
    await started;
    expect(response.status).toBe(200);

    for (const [actor, thread, run] of [
      [other, threadId, runId],
      [userId, threadId, crypto.randomUUID()],
      [userId, elsewhere.id, runId],
      [userId, "not-a-uuid", runId],
      [userId, threadId, "not-a-uuid"],
    ] as const) {
      const refused = await stop(harness.app, actor, thread, run);
      expect(refused.status, `${actor === other ? "other" : "owner"} ${thread} ${run}`).toBe(404);
      expect(await refused.json()).toEqual({ error: "not_found" });
    }
    expect(harness.runs.isRunning(threadId)).toBe(true);
    release();
    expect((await readSseEvents(response)).at(-1)?.type).toBe("RUN_FINISHED");
  });

  test("a second stop while the run is stopping is 202 too; once it ended, 409 run_finished", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const { release, started } = heldRun();
    const response = await say(harness.app, userId, threadId, runId);
    await started;
    expect((await stop(harness.app, userId, threadId, runId)).status).toBe(202);
    expect((await stop(harness.app, userId, threadId, runId)).status).toBe(202);
    release();
    expect((await readSseEvents(response)).at(-1)).toMatchObject({ type: "RUN_ERROR", code: "cancelled" });
    await harness.runs.drain();
    const late = await stop(harness.app, userId, threadId, runId);
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ error: "run_finished", status: "cancelled" });
  });

  test("a client's upper-case run id is stopped through its lower-case URL", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const { release, started } = heldRun();
    const response = await say(harness.app, userId, threadId.toUpperCase(), runId.toUpperCase());
    await started;
    expect(response.status).toBe(200);
    expect((await stop(harness.app, userId, threadId, runId)).status).toBe(202);
    release();
    expect((await readSseEvents(response)).at(-1)).toMatchObject({ type: "RUN_ERROR", code: "cancelled" });
  });

  test("a run waiting for an answer is 409 run_finished; a running row with no run playing here is 409 run_not_active", async () => {
    const userId = await makeActor();
    const bot = await seedBot(harness.db, { userId });
    const waiting = await createThread(harness.db, { userId, botId: bot.id });
    const waitingRun = await createRun(harness.db, { threadId: waiting.id, status: "waiting_input" });
    const refused = await stop(harness.app, userId, waiting.id, waitingRun.id);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "run_finished", status: "waiting_input" });

    const orphan = await createThread(harness.db, { userId, botId: bot.id });
    const orphanRun = await createRun(harness.db, { threadId: orphan.id, status: "running" });
    const notActive = await stop(harness.app, userId, orphan.id, orphanRun.id);
    expect(notActive.status).toBe(409);
    expect(await notActive.json()).toEqual({ error: "run_not_active" });
  });

  // Run 40 trials across two actors so each stays within the 30-send request budget.
  test.each([1, 2])("a stop racing the run's natural end: exactly one terminal, and it agrees with the run's status (batch %i)", async () => {
    const userId = await makeActor();
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 80 }), async (delayMs) => {
        const threadId = crypto.randomUUID();
        const runId = crypto.randomUUID();
        const response = await say(llm.app, userId, threadId, runId);
        expect(response.status).toBe(200);
        const reading = readSseEvents(response);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        const stopped = await stop(llm.app, userId, threadId, runId);
        const frames = await reading;
        await llm.runs.drain();

        const status = (await getLatestRunForThread(llm.db, { threadId }))?.status;
        const terminals = (await llm.db.select().from(events).where(eq(events.threadId, threadId)).orderBy(events.seq)).filter(
          (row) => row.type === "RUN_FINISHED" || row.type === "RUN_ERROR",
        );
        expect(terminals).toHaveLength(1);
        expect(frames.filter((frame) => frame.type === "RUN_FINISHED" || frame.type === "RUN_ERROR")).toHaveLength(1);
        if (status === "completed") expect(terminals[0]!.type).toBe("RUN_FINISHED");
        else {
          expect(status).toBe("cancelled");
          expect(terminals[0]!.payload).toMatchObject({ code: "cancelled" });
          expect(stopped.status).toBe(202);
        }
        if (stopped.status === 409) expect(status).toBe("completed");
        else expect(stopped.status).toBe(202);
      }),
      { numRuns: 20 },
    );
  }, 120_000);
});
