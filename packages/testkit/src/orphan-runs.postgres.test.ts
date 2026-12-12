import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { verifyEvents } from "@ag-ui/client";
import type { BaseEvent } from "@ag-ui/core";
import { from, lastValueFrom, toArray } from "rxjs";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { INTERRUPTED_RUN_ERROR_MESSAGE } from "@ownbot/contracts";
import { compareProjection } from "@ownbot/core";
import {
  type Bot,
  type Db,
  createThread,
  getLatestRunForThread,
  loadMessages,
  loadThreadEvents,
} from "@ownbot/db";
import { type ScratchDatabase, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { type EventPipelineConfig } from "@ownbot/runner/executor/event-pipeline.ts";
import { type RunInput } from "@ownbot/runner/executor/agent-runtime.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { executeRun, messageText } from "@ownbot/runner/executor/run-executor.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { settleOrphanedRuns } from "@ownbot/runner/executor/orphan-runs.ts";
import { toWireEvent } from "@ownbot/runner/agui/event-log.ts";
import { seedActor } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * The startup sweep of orphaned runs. A process "crashes" mid-run (the executor
 * is dropped without a terminal, after one checkpoint batch and with one batch still pending);
 * the sweep then fails the run with one RUN_ERROR {code: "interrupted"}. The sweep touches every
 * running run of the database, so this runs on a throwaway database, not the shared test one.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

/** Batches are written only when two frames are pending (no checkpoint timer). */
const CAP_TWO: EventPipelineConfig = { checkpointMs: 0, batchMaxBytes: 64 * 1024, batchMaxFrames: 2 };

const ids = (input: RunInput) => ({ threadId: input.threadId, runId: input.runId });

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition not reached");
}

describe.skipIf(!enabled)("startup sweep of orphaned runs (Postgres)", () => {
  let scratch: ScratchDatabase;
  let db: Db;
  let userId: string;
  let bot: Bot;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    db = scratch.handle.db;
    await migrate(db, { migrationsFolder });
    userId = await seedActor(db);
    bot = await seedBot(db, { userId });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  /** Starts a run that streams "Xin ", "chào" (written), " mất" (pending), then never returns. */
  async function crashMidRun(): Promise<{ threadId: string; sent: BaseEvent[] }> {
    const thread = await createThread(db, { userId, botId: bot.id });
    const frames = executeRun(
      {
        db,
        eventPipeline: CAP_TWO,
        runtime: framesOf({
          async run(input, events) {
            await events({ type: "thread.message.created", payload: { ...ids(input), messageId: "a1", role: "assistant" } });
            for (const delta of ["Xin ", "chào", " mất"]) {
              await events({ type: "thread.progress", payload: { ...ids(input), messageId: "a1", delta } });
            }
            await new Promise(() => {});
          },
        }),
      },
      { actorId: userId, bot, thread, runId: crypto.randomUUID(), userMessages: [{ id: crypto.randomUUID(), text: "chào bạn" }] },
    )[Symbol.asyncIterator]();
    const sent: BaseEvent[] = [];
    while (sent.filter((frame) => frame.type === "TEXT_MESSAGE_CONTENT").length < 3) {
      const next = await frames.next();
      if (next.done) throw new Error("the run ended");
      sent.push(next.value);
    }
    await waitFor(async () => {
      const rows = await loadMessages(db, { threadId: thread.id, userId });
      return messageText(rows.find((row) => row.id === "a1")?.content) === "Xin chào";
    });
    // The process dies here: the iterator is dropped, the pending " mất" is never written.
    return { threadId: thread.id, sent };
  }

  test("a crashed run fails with one RUN_ERROR interrupted; its log verifies and projects", async () => {
    const { threadId, sent } = await crashMidRun();
    const before = await loadThreadEvents(db, { threadId, userId });
    expect((await getLatestRunForThread(db, { threadId }))?.status).toBe("running");

    const logs = captureLogs();
    let settled: number;
    try {
      settled = await settleOrphanedRuns(db);
      expect(logs.events).toEqual([{ event: "runs.settled_orphans", count: 1 }]);
    } finally {
      logs.restore();
    }
    expect(settled).toBe(1);

    const run = await getLatestRunForThread(db, { threadId });
    expect(run?.status).toBe("failed");
    expect(run?.finishedAt).toBeInstanceOf(Date);

    const stored = await loadThreadEvents(db, { threadId, userId });
    expect(stored.slice(0, before.length)).toEqual(before);
    expect(stored.slice(before.length).map(({ seq, type, payload, runId }) => ({ seq, type, payload, runId }))).toEqual([
      {
        seq: before.at(-1)!.seq + 1,
        type: "RUN_ERROR",
        payload: { type: "RUN_ERROR", message: INTERRUPTED_RUN_ERROR_MESSAGE, code: "interrupted" },
        runId: run!.id,
      },
    ]);
    // TEXT_MESSAGE_START a1 stays open: RUN_ERROR may end a run at any point (verify.ts:952-956).
    const wire = stored.map(toWireEvent).filter((frame): frame is BaseEvent => frame !== null);
    expect(wire.map((frame) => frame.type)).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "RUN_ERROR",
    ]);
    expect(await lastValueFrom(from(wire).pipe(verifyEvents(), toArray()))).toEqual(wire);

    const rows = await loadMessages(db, { threadId, userId });
    expect(compareProjection(stored, rows).problems).toEqual([]);
    // At most one batch is lost: the client saw " mất", the log kept the written batch.
    expect(sent.filter((frame) => frame.type === "TEXT_MESSAGE_CONTENT").map((frame) => frame.delta)).toEqual([
      "Xin ",
      "chào",
      " mất",
    ]);
    expect(messageText(rows.find((row) => row.id === "a1")?.content)).toBe("Xin chào");
  });

  test("a second sweep is a no-op", async () => {
    const { threadId } = await crashMidRun();
    await settleOrphanedRuns(db);
    const once = await loadThreadEvents(db, { threadId, userId });
    const run = await getLatestRunForThread(db, { threadId });

    const logs = captureLogs();
    try {
      expect(await settleOrphanedRuns(db)).toBe(0);
      expect(logs.events).toEqual([]);
    } finally {
      logs.restore();
    }
    expect(await loadThreadEvents(db, { threadId, userId })).toEqual(once);
    expect(await getLatestRunForThread(db, { threadId })).toEqual(run);
  });

  test("runs that are not running are left alone", async () => {
    const thread = await createThread(db, { userId, botId: bot.id });
    for await (const _frame of executeRun(
      {
        db,
        eventPipeline: CAP_TWO,
        runtime: framesOf({
          async run(input, events) {
            await events({ type: "run.completed", payload: ids(input) });
          },
        }),
      },
      { actorId: userId, bot, thread, runId: crypto.randomUUID(), userMessages: [{ id: crypto.randomUUID(), text: "hi" }] },
    )) {
      // drain
    }
    const events = await loadThreadEvents(db, { threadId: thread.id, userId });
    const run = await getLatestRunForThread(db, { threadId: thread.id });

    expect(await settleOrphanedRuns(db)).toBe(0);
    expect(run?.status).toBe("completed");
    expect(await getLatestRunForThread(db, { threadId: thread.id })).toEqual(run);
    expect(await loadThreadEvents(db, { threadId: thread.id, userId })).toEqual(events);
  });
});
