import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { compactExpiredTextDeltas, createRun, createThread, insertEvents, loadRunEventsThrough, loadThreadEventsAfter, lockThreadForWrite, replayEvents, runs } from "@ownbot/db";
import { createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { seedBot } from "@ownbot/db/test-seed";
import { expect, onTestFinished, test } from "vitest";
import { seedActor } from "./harness.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("text delta compaction preserves old cursors and non-text events", async () => {
  const scratch = await createScratchDatabase();
  onTestFinished(() => scratch.drop());
  const { db } = scratch.handle;
  await migrate(db, { migrationsFolder });
  const userId = await seedActor(db);
  const bot = await seedBot(db, { userId });
  const thread = await createThread(db, { userId, botId: bot.id });
  const run = await createRun(db, { threadId: thread.id, status: "completed" });
  const scope = { userId, threadId: thread.id, runId: run.id };
  const type = "TEXT_MESSAGE_CONTENT";
  const parts = await db.transaction(async (tx) => {
    await lockThreadForWrite(tx, scope);
    return insertEvents(tx, { ...scope, events: [
      { runId: run.id, type, payload: { type, messageId: "answer", delta: "Xin 🌏" } },
      { runId: run.id, type, payload: { type, messageId: "answer", delta: " chào" } },
      { runId: run.id, type: "RUN_FINISHED", payload: { type: "RUN_FINISHED", runId: run.id } },
    ] });
  });
  const [head, tail, terminal] = parts;
  const text = (rows: typeof parts) => rows.flatMap(({ type: kind, payload }) => kind === type ? [(payload as { delta: string }).delta] : []);
  const original = await loadThreadEventsAfter(db, { ...scope, afterSeq: 0 });
  expect(await compactExpiredTextDeltas(db, 30)).toBe(0);
  await db.update(runs).set({ finishedAt: new Date(0) }).where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));

  expect(await compactExpiredTextDeltas(db, 30)).toBe(1);
  expect(await compactExpiredTextDeltas(db, 30)).toBe(0);
  const compacted = await loadThreadEventsAfter(db, { ...scope, afterSeq: 0 });
  expect(compacted.map(({ seq }) => seq)).toEqual([tail!.seq, terminal!.seq]);
  expect(text(compacted).join("")).toBe(text(original).join(""));
  expect(compacted.at(-1)).toEqual(terminal);
  expect(text(await loadThreadEventsAfter(db, { ...scope, afterSeq: head!.seq }))).toEqual([" chào"]);
  expect(text(await loadThreadEventsAfter(db, { ...scope, afterSeq: 0, throughSeq: head!.seq }))).toEqual(["Xin 🌏"]);
  expect(text(await loadRunEventsThrough(db, { ...scope, maxSeq: head!.seq }))).toEqual(["Xin 🌏"]);
  expect(text(await replayEvents(db, { threadId: thread.id, lastSeenEventId: head!.id }))).toEqual([" chào"]);
});
