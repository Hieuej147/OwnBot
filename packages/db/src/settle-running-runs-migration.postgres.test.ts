import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { DatabaseHandle } from "./client.ts";
import {
  type ScratchDatabase,
  applyMigrationsBefore,
  createScratchDatabase,
  migrationsFolder,
} from "./migration-test-db.ts";

/**
 * Migrations 0016 (settle running runs) and 0017 (runs_one_running_per_thread), applied to a
 * throwaway database holding running runs written under the 0015 schema, including a thread with
 * two of them, which the index alone could not accept.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0015: the schema before the settlement. */
const MIGRATIONS_BEFORE_SETTLE = 16;

// The text migration 0016 stored; readers replace it with the current INTERRUPTED_RUN_ERROR_MESSAGE.
const INTERRUPTED = { type: "RUN_ERROR", message: "The run was interrupted because the server stopped.", code: "interrupted" };

async function seedThread(handle: DatabaseHandle): Promise<string> {
  const userId = crypto.randomUUID();
  const botId = crypto.randomUUID();
  const threadId = crypto.randomUUID();
  const { db } = handle;
  await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
  await db.execute(sql`insert into bots (id, user_id, name, is_default) values (${botId}, ${userId}, 'Assistant', true)`);
  await db.execute(sql`insert into threads (id, user_id, bot_id) values (${threadId}, ${userId}, ${botId})`);
  return threadId;
}

async function insertRun(handle: DatabaseHandle, threadId: string, status: string, createdAt: string): Promise<string> {
  const id = crypto.randomUUID();
  await handle.db.execute(
    sql`insert into runs (id, thread_id, status, created_at) values (${id}, ${threadId}, ${status}, ${createdAt})`,
  );
  return id;
}

async function insertEvent(handle: DatabaseHandle, threadId: string, runId: string, seq: number, type: string) {
  await handle.db.execute(
    sql`insert into events (thread_id, run_id, seq, type, payload) values (${threadId}, ${runId}, ${seq}, ${type}, ${JSON.stringify({ type })}::jsonb)`,
  );
}

async function runRows(handle: DatabaseHandle) {
  return handle.db.execute<{ id: string; thread_id: string; status: string; finished: boolean }>(
    sql`select id, thread_id, status, finished_at is not null as finished from runs order by thread_id, created_at`,
  );
}

async function eventRows(handle: DatabaseHandle) {
  return handle.db.execute<{ thread_id: string; run_id: string; seq: number; type: string; payload: unknown; at_finish: boolean }>(sql`
    select e.thread_id, e.run_id, e.seq::int as seq, e.type, e.payload,
           e.created_at = r.finished_at as at_finish
    from events e join runs r on r.id = e.run_id and r.thread_id = e.thread_id
    order by e.thread_id, e.seq
  `);
}

describe.skipIf(!enabled)("0016 settle running runs + 0017 one running run per thread", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  /** Thread with a completed run (seq 1–2) then two running runs, the first with seq 3–4. */
  let busy: { threadId: string; completed: string; older: string; newer: string };
  /** Thread with one running run and no event. */
  let quiet: { threadId: string; running: string };
  /** Thread with only a cancelled run. */
  let idle: { threadId: string; cancelled: string };

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_SETTLE);

    const busyThread = await seedThread(handle);
    busy = {
      threadId: busyThread,
      completed: await insertRun(handle, busyThread, "completed", "2026-10-17T10:00:00Z"),
      older: await insertRun(handle, busyThread, "running", "2026-10-17T10:01:00Z"),
      newer: await insertRun(handle, busyThread, "running", "2026-10-17T10:02:00Z"),
    };
    await insertEvent(handle, busyThread, busy.completed, 1, "RUN_STARTED");
    await insertEvent(handle, busyThread, busy.completed, 2, "RUN_FINISHED");
    await insertEvent(handle, busyThread, busy.older, 3, "RUN_STARTED");
    await insertEvent(handle, busyThread, busy.older, 4, "TEXT_MESSAGE_START");

    const quietThread = await seedThread(handle);
    quiet = { threadId: quietThread, running: await insertRun(handle, quietThread, "running", "2026-10-17T10:03:00Z") };
    const idleThread = await seedThread(handle);
    idle = { threadId: idleThread, cancelled: await insertRun(handle, idleThread, "cancelled", "2026-10-17T10:04:00Z") };

    await migrate(handle.db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("every running run is failed with finished_at; other runs are untouched", async () => {
    const byId = new Map((await runRows(handle)).map((row) => [row.id, row]));
    for (const id of [busy.older, busy.newer, quiet.running]) {
      expect(byId.get(id)).toMatchObject({ status: "failed", finished: true });
    }
    expect(byId.get(busy.completed)).toMatchObject({ status: "completed", finished: false });
    expect(byId.get(idle.cancelled)).toMatchObject({ status: "cancelled", finished: false });
  });

  test("one RUN_ERROR interrupted per settled run, after the thread's last seq, in run order", async () => {
    const rows = await eventRows(handle);
    const settled = rows.filter((row) => row.type === "RUN_ERROR");
    const expected = [
      { thread_id: busy.threadId, run_id: busy.older, seq: 5 },
      { thread_id: busy.threadId, run_id: busy.newer, seq: 6 },
      { thread_id: quiet.threadId, run_id: quiet.running, seq: 1 },
    ].map((row) => ({ ...row, type: "RUN_ERROR", payload: INTERRUPTED, at_finish: true }));
    expect(settled).toEqual(expected.sort((a, b) => a.thread_id.localeCompare(b.thread_id) || a.seq - b.seq));
    expect(rows.filter((row) => row.thread_id === busy.threadId).map((row) => row.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(rows.filter((row) => row.thread_id === idle.threadId)).toEqual([]);
  });

  test("0016 again changes nothing", async () => {
    const runsBefore = await runRows(handle);
    const eventsBefore = await eventRows(handle);
    const settle = readMigrationFiles({ migrationsFolder })[MIGRATIONS_BEFORE_SETTLE]!;
    for (const statement of settle.sql) await handle.db.execute(sql.raw(statement));
    expect(await runRows(handle)).toEqual(runsBefore);
    expect(await eventRows(handle)).toEqual(eventsBefore);
  });

  test("0017: a second running run in a thread is refused (23505), one is allowed", async () => {
    await insertRun(handle, quiet.threadId, "running", "2026-10-17T11:00:00Z");
    const error = await insertRun(handle, quiet.threadId, "running", "2026-10-17T11:01:00Z").then(
      () => undefined,
      (caught: unknown) => caught as { cause?: { code?: string; constraint_name?: string } },
    );
    expect(error?.cause).toMatchObject({ code: "23505", constraint_name: "runs_one_running_per_thread" });
    await insertRun(handle, quiet.threadId, "completed", "2026-10-17T11:02:00Z");
  });
});
