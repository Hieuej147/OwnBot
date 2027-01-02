import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Pool } from "pg";
import { type BackgroundJob, type BackgroundJobHandlers, type JobReceipt, backgroundJobKey } from "@ownbot/adapter-kit";
import { JOB_OUTBOX_CHANNEL, type DatabaseHandle, type DbTransaction, cancelBackgroundJob, createDb, deleteUsersByIds, isCurrentBackgroundJob, jobOutbox, publishJobOutboxBatch, stageBackgroundJob } from "@ownbot/db";
import { type ScratchDatabase, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { createJobReconciler } from "@ownbot/runner/services/background-jobs.ts";
import { assertTestDatabaseUrl, testDatabaseUrl } from "./test-database.ts";
import { GraphileJobPublisher, GraphileJobWorkerHost, createBackgroundJobPool, createPostgresReconciliationLeadership } from "@ownbot/adapters";
import { seedDevUser } from "@ownbot/db/test-seed";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("durable queue foundation (Postgres)", () => {
  let handle: DatabaseHandle;
  let pool: Pool;
  let publisher: GraphileJobPublisher;
  let userId: string;
  let scratch: ScratchDatabase;
  const keys = new Set<string>();
  const stops: Array<() => Promise<void>> = [];
  const others: string[] = [];
  const report = vi.fn();
  const future = new Date("2099-01-01T00:00:00Z");

  // A Graphile host claims every user of its task list. Different test fixtures must not share
  // that queue when they install different handlers, even when all entity ids are isolated.
  beforeAll(async () => {
    assertTestDatabaseUrl(testDatabaseUrl());
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
  });
  afterAll(async () => { await scratch?.drop(); });

  beforeEach(async () => {
    const url = scratch.url;
    pool = createBackgroundJobPool({ connectionString: url, maxConnections: 4, report });
    handle = createDb(url);
    userId = crypto.randomUUID();
    await seedDevUser(handle.db, { id: userId, email: `${userId}@example.com` });
    publisher = new GraphileJobPublisher(pool, report);
    await publisher.initialize();
    report.mockClear();
  });
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
    for (const key of keys) await publisher.cancel({ userId: key.slice(0, 36), key, revision: 1 });
    keys.clear();
    await publisher.close();
    await deleteUsersByIds(handle.db, [userId, ...others.splice(0)]);
    await handle.close();
    await pool.end();
  });

  function job(): Extract<BackgroundJob, { name: "run.continue" }> {
    return { name: "run.continue", payload: { userId, threadId: crypto.randomUUID(), runId: crypto.randomUUID() } };
  }
  async function stage(input: BackgroundJob = job(), availableAt = future) {
    const receipt = await stageBackgroundJob(handle.db, { job: input, availableAt });
    keys.add(receipt.key);
    return { job: input, receipt };
  }
  const publish = () => publishJobOutboxBatch(handle.db, { publish: async (item, transaction) => {
    if (item.operation === "cancel") await publisher.cancel(item.receipt, transaction);
    else await publisher.enqueue({ job: item.job, receipt: item.receipt }, { ...item, ifMissing: item.repair }, transaction);
  } });
  async function queueRow(key: string) {
    return (await pool.query<{ payload: unknown; run_at: Date; max_attempts: number; attempts: number; last_error: string | null }>("select payload, run_at, max_attempts, attempts, last_error from graphile_worker._private_jobs where key = $1", [key])).rows[0];
  }
  async function outbox(receipt: JobReceipt) {
    return (await handle.db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, receipt.userId), eq(jobOutbox.key, receipt.key))))[0]!;
  }
  function host(onRun: BackgroundJobHandlers["run.continue"]) {
    const worker = new GraphileJobWorkerHost(pool, { isCurrent: (receipt) => isCurrentBackgroundJob(handle.db, receipt), report, onFatal: vi.fn(), concurrency: 1 });
    stops.push(() => worker.stop());
    return { worker, handlers: { "task.start": async () => {}, "task.continue": async () => {}, "task.notice": async () => {}, "remote.delete": async () => {}, "run.continue": onRun, "routine.recover": async () => {}, "routine.wakeup": async () => {}, "messaging.deliver": async () => {}, "bot.delivery": async () => {}, "chat.queue": async () => {}, "bot.reply": async () => {}, "channel.task": async () => {}, "channel.result": async () => {}, "channel.route": async () => {}, "channel.summary": async () => {}, "memory.review": async () => {}, "memory.sync": async () => {}, "teach.expire": async () => {} } satisfies BackgroundJobHandlers };
  }

  test("a business rollback leaves no job, while a committed intent is publishable", async () => {
    const input = job();
    await expect(handle.db.transaction(async (tx) => {
      await stageBackgroundJob(tx, { job: input, availableAt: future });
      throw new Error("business transaction rolled back");
    })).rejects.toThrow("rolled back");
    expect(await isCurrentBackgroundJob(handle.db, { userId, key: backgroundJobKey(input), revision: 1 })).toBe(false);
    const committed = await stage(input);
    await publish();
    expect(await queueRow(committed.receipt.key)).toMatchObject({ payload: committed, run_at: future, max_attempts: 10 });
    expect((await outbox(committed.receipt)).publishedRevision).toBe(1);
  });

  test("transactional Graphile dispatch preserves receipt fencing and lost-job repair", async () => {
    const due = new Date(0);
    const task: Extract<BackgroundJob, { name: "routine.wakeup" }> = {
      name: "routine.wakeup",
      payload: { userId, routineId: crypto.randomUUID(), scheduledFor: due.toISOString() },
    };
    const key = backgroundJobKey(task);
    keys.add(key);

    // Exercise admission and dispatch in one transaction with the existing durable intent.
    async function dispatchIn(tx: DbTransaction, job: typeof task) {
      const availableAt = new Date(job.payload.scheduledFor);
      const receipt = await stageBackgroundJob(tx, { job, availableAt });
      const envelope = { job, receipt };
      await publisher.enqueue(envelope, { availableAt, maxAttempts: 10 },
        async (strings, ...parameters) => await tx.execute(sql(strings, ...parameters)));
      await tx.update(jobOutbox).set({ publishedRevision: receipt.revision })
        .where(and(eq(jobOutbox.userId, receipt.userId), eq(jobOutbox.key, receipt.key), eq(jobOutbox.revision, receipt.revision)));
      return envelope;
    }

    await expect(handle.db.transaction(async (tx) => {
      await dispatchIn(tx, task);
      expect(await queueRow(key)).toBeUndefined();
      throw new Error("Business update rolled back");
    })).rejects.toThrow("Business update rolled back");
    expect(await queueRow(key)).toBeUndefined();
    expect(await isCurrentBackgroundJob(handle.db, { userId, key, revision: 1 })).toBe(false);

    const initial = await handle.db.transaction((tx) => dispatchIn(tx, task));
    expect(await queueRow(key)).toMatchObject({ payload: initial, run_at: due });
    const nextTime = new Date(60_000);
    const current = await handle.db.transaction((tx) => dispatchIn(tx, {
      ...task, payload: { ...task.payload, scheduledFor: nextTime.toISOString() },
    }));
    expect(current.receipt.revision).toBe(initial.receipt.revision + 1);
    expect(await queueRow(key)).toMatchObject({ payload: current, run_at: nextTime });
    expect(await isCurrentBackgroundJob(handle.db, initial.receipt)).toBe(false);
    expect((await outbox(current.receipt)).publishedRevision).toBe(current.receipt.revision);

    await publisher.cancel(current.receipt);
    expect(await queueRow(key)).toBeUndefined();
    await publish();
    expect(await queueRow(key)).toMatchObject({ payload: current, run_at: nextTime });
    expect(await isCurrentBackgroundJob(handle.db, initial.receipt)).toBe(false);
    expect(await isCurrentBackgroundJob(handle.db, current.receipt)).toBe(true);
  });

  test("a crash after publish before acknowledgement replays one keyed job", async () => {
    const input = await stage();
    await expect(publishJobOutboxBatch(handle.db, { publish: async (item) => {
      await publisher.enqueue({ job: item.job, receipt: item.receipt }, item);
      throw new Error("process stopped before ack");
    } })).rejects.toThrow("before ack");
    expect((await outbox(input.receipt)).publishedRevision).toBeNull();
    expect(await queueRow(input.receipt.key)).toMatchObject({ payload: input });
    await publish();
    expect((await pool.query("select count(*)::int as n from graphile_worker.jobs where key = $1", [input.receipt.key])).rows).toEqual([{ n: 1 }]);
    expect((await outbox(input.receipt)).publishedRevision).toBe(1);
  });

  test("a rejected relay batch rolls back Graphile writes and the outbox acknowledgement", async () => {
    const input = await stage();
    await expect(publishJobOutboxBatch(handle.db, { publish: async (item, transaction) => {
      await publisher.enqueue({ job: item.job, receipt: item.receipt }, item, transaction);
      expect(await queueRow(input.receipt.key)).toBeUndefined();
      throw new Error("Publication rolled back");
    } })).rejects.toThrow("Publication rolled back");
    expect(await queueRow(input.receipt.key)).toBeUndefined();
    expect((await outbox(input.receipt)).publishedRevision).toBeNull();
    await publish();
    expect(await queueRow(input.receipt.key)).toMatchObject({ payload: input });
    expect((await outbox(input.receipt)).publishedRevision).toBe(input.receipt.revision);
  });

  test("replacement changes the occurrence and delayed time; cancellation is idempotent and scoped", async () => {
    const input: BackgroundJob = { name: "routine.wakeup", payload: { userId, routineId: crypto.randomUUID(), scheduledFor: future.toISOString() } };
    const first = await stage(input);
    await publish();
    const later = new Date("2099-02-01T00:00:00Z");
    const replacement = await stage({ ...input, payload: { ...input.payload, scheduledFor: later.toISOString() } }, later);
    await publish();
    expect(await queueRow(first.receipt.key)).toMatchObject({ payload: replacement, run_at: later });
    expect(await isCurrentBackgroundJob(handle.db, first.receipt)).toBe(false);
    const stranger = crypto.randomUUID();
    expect(await cancelBackgroundJob(handle.db, { ...input, payload: { ...input.payload, userId: stranger } })).toBeUndefined();
    expect(await isCurrentBackgroundJob(handle.db, replacement.receipt)).toBe(true);
    const cancelled = await cancelBackgroundJob(handle.db, input);
    expect(await cancelBackgroundJob(handle.db, input)).toEqual(cancelled);
    await publish();
    expect(await queueRow(first.receipt.key)).toBeUndefined();
    expect(await isCurrentBackgroundJob(handle.db, replacement.receipt)).toBe(false);
  });

  test("equal run ids from different users never replace each other's jobs", async () => {
    const firstJob = job();
    const first = await stage(firstJob);
    const secondUser = crypto.randomUUID();
    others.push(secondUser);
    await seedDevUser(handle.db, { id: secondUser, email: `${secondUser}@example.com` });
    const second = await stage({ ...firstJob, payload: { ...firstJob.payload, userId: secondUser } });
    await publish();
    expect(first.receipt.key).not.toBe(second.receipt.key);
    expect(await queueRow(first.receipt.key)).toMatchObject({ payload: first });
    expect(await queueRow(second.receipt.key)).toMatchObject({ payload: second });
  });

  test("memory reviews use thread keys and share a serial queue only within the same user", async () => {
    const otherUser = crypto.randomUUID();
    others.push(otherUser);
    await seedDevUser(handle.db, { id: otherUser, email: `${otherUser}@example.com` });
    const jobs = await Promise.all([userId, userId, otherUser].map((owner) => stage({
      name: "memory.review", payload: { userId: owner, botId: crypto.randomUUID(), threadId: crypto.randomUUID() },
    })));
    await publish();
    const jobKeys = jobs.map(({ receipt }) => receipt.key);
    const { rows } = await pool.query<{ key: string; queue_name: string }>(
      "select key, queue_name from graphile_worker.jobs where key = any($1::text[])", [jobKeys],
    );
    const queues = new Map(rows.map((row) => [row.key, row.queue_name]));
    expect(queues.size).toBe(3);
    expect(jobKeys.map((key) => queues.get(key))).toEqual([
      `memory.review:${userId}`, `memory.review:${userId}`, `memory.review:${otherUser}`,
    ]);
  });

  test("a live runner waits for its active handler during graceful shutdown", async () => {
    const entered = deferred();
    const release = deferred();
    const input = await stage(job(), new Date(0));
    await publish();
    const { worker, handlers } = host(async () => { entered.resolve(); await release.promise; });
    try {
      await worker.start(handlers);
      await entered.promise;
      let ended = false;
      const stopping = worker.stop().then(() => { ended = true; });
      // stop has been invoked while the handler remains behind its explicit barrier.
      expect(ended).toBe(false);
      release.resolve();
      await stopping;
      expect(ended).toBe(true);
      expect(await queueRow(input.receipt.key)).toBeUndefined();
    } finally { release.resolve(); }
  });

  test("a cancelled receipt queued before cancellation never enters the business handler", async () => {
    const stale = await stage(job(), new Date(0));
    await publish();
    await cancelBackgroundJob(handle.db, stale.job);
    // Keep the stale queue row deliberately; this models a crash before cancellation publication.
    const sentinelJob = job();
    const sentinel = await stage(sentinelJob, new Date(0));
    await publisher.enqueue(sentinel, { availableAt: new Date(0), maxAttempts: 10 });
    const entered = deferred();
    const received: string[] = [];
    const { worker, handlers } = host(async (payload) => { received.push(payload.runId); entered.resolve(); });
    await worker.start(handlers);
    await entered.promise;
    await worker.stop();
    expect(received).toEqual([sentinelJob.payload.runId]);
  });

  test("only committed job revisions wake the relay; publication acknowledgements stay silent", async () => {
    const received: string[] = [];
    const initial = deferred();
    const barrier = deferred();
    const listener = await handle.listen(JOB_OUTBOX_CHANNEL, (payload) => {
      received.push(payload);
      if (payload === "") initial.resolve();
      if (payload === "barrier") barrier.resolve();
    });
    try {
      await expect(handle.db.transaction(async (tx) => {
        await stageBackgroundJob(tx, { job: job(), availableAt: future });
        throw new Error("rollback");
      })).rejects.toThrow("rollback");
      await stage();
      await initial.promise;
      await publish();
      await handle.db.execute(sql`select pg_notify(${JOB_OUTBOX_CHANNEL}, 'barrier')`);
      await barrier.promise;
      expect(received).toEqual(["", "barrier"]);
    } finally { await listener.unlisten(); }
  });

  test("an acknowledged job can be repaired with its current receipt after a stale replay", async () => {
    const input = job();
    const stale = await stage(input, new Date(0));
    const current = await stage(input, new Date(0));
    await publish();
    await publisher.cancel(current.receipt);
    expect(await queueRow(current.receipt.key)).toBeUndefined();
    // Re-offering a stale payload must not make the old receipt current again.
    await publisher.enqueue(stale, { availableAt: new Date(0), maxAttempts: 10 });
    expect(await isCurrentBackgroundJob(handle.db, stale.receipt)).toBe(false);
    const pending = await publishJobOutboxBatch(handle.db, { pendingOnly: true, publish: async () => {
      throw new Error("The acknowledged revision should be handled by repair");
    } });
    expect(pending.count).toBe(0);
    expect(await queueRow(current.receipt.key)).toMatchObject({ payload: stale });

    const leadership = createPostgresReconciliationLeadership(pool, Math.floor(Math.random() * 1_000_000));
    const reconciler = createJobReconciler({ db: handle.db, publisher, leadership, listen: handle.listen });
    stops.push(() => reconciler.stop());
    await reconciler.reconcile();
    expect(await queueRow(current.receipt.key)).toMatchObject({ payload: current });
    expect(await isCurrentBackgroundJob(handle.db, current.receipt)).toBe(true);
    expect((await outbox(current.receipt)).publishedRevision).toBe(current.receipt.revision);
  });

  test("reconciliation repairs a lost due queue row and publishes bounded cursor pages", async () => {
    const first = await stage(job(), new Date(0));
    const second = await stage(job(), new Date(0));
    const send = async (item: Parameters<Parameters<typeof publishJobOutboxBatch>[1]["publish"]>[0]) => publisher.enqueue({ job: item.job, receipt: item.receipt }, item);
    const page1 = await publishJobOutboxBatch(handle.db, { batchSize: 1, publish: send });
    expect(page1.cursor).not.toBeNull();
    const page2 = await publishJobOutboxBatch(handle.db, { batchSize: 1, cursor: page1.cursor, publish: send });
    expect(page2.count).toBe(1);
    const page3 = await publishJobOutboxBatch(handle.db, { batchSize: 1, cursor: page2.cursor, publish: send });
    expect(page3).toEqual({ count: 0, cursor: null });
    await publisher.cancel(first.receipt);
    expect(await queueRow(first.receipt.key)).toBeUndefined();
    const leadership = createPostgresReconciliationLeadership(pool, Math.floor(Math.random() * 1_000_000));
    const reconciler = createJobReconciler({ db: handle.db, publisher, leadership });
    stops.push(() => reconciler.stop());
    await reconciler.reconcile();
    expect(await queueRow(first.receipt.key)).toMatchObject({ payload: first });
    expect(await queueRow(second.receipt.key)).toMatchObject({ payload: second });
  });

  test("leadership excludes a second reconciler and is transferred on release", async () => {
    const key = Math.floor(Math.random() * 1_000_000);
    const leader = createPostgresReconciliationLeadership(pool, key);
    const follower = createPostgresReconciliationLeadership(pool, key);
    stops.push(() => leader.release(), () => follower.release());
    expect(await leader.tryAcquire()).toBe(true);
    expect(await follower.tryAcquire()).toBe(false);
    await leader.release();
    expect(await follower.tryAcquire()).toBe(true);
  });

  test("repair preserves retry attempts and backoff for the current queued revision", async () => {
    const input = await stage(job(), new Date(0));
    await publish();
    const backoff = new Date("2099-06-01T00:00:00Z");
    await pool.query("select graphile_worker.reschedule_jobs(array[id], run_at := $2::timestamptz, attempts := 3) from graphile_worker.jobs where key = $1", [input.receipt.key, backoff]);
    await publish();
    expect(await queueRow(input.receipt.key)).toMatchObject({ attempts: 3, run_at: backoff });
  });

  test("handler failure is persisted as fixed text and can retry without exposing payloads", async () => {
    const input = await stage(job(), new Date(0));
    await publish();
    const failed = deferred();
    const { worker, handlers } = host(async () => {
      failed.resolve();
      throw new Error("SENTINEL_PRIVATE_PROVIDER_PAYLOAD");
    });
    await worker.start(handlers);
    await failed.promise;
    await worker.stop();
    expect(await queueRow(input.receipt.key)).toMatchObject({ attempts: 1, last_error: expect.stringContaining("Background job failed") });
    expect(JSON.stringify(await queueRow(input.receipt.key))).not.toContain("SENTINEL_PRIVATE_PROVIDER_PAYLOAD");
    expect(JSON.stringify(report.mock.calls)).not.toContain("SENTINEL_PRIVATE_PROVIDER_PAYLOAD");
    await pool.query("select graphile_worker.reschedule_jobs(array[id], run_at := '2000-01-01'::timestamptz) from graphile_worker.jobs where key = $1", [input.receipt.key]);
    const succeeded = deferred();
    const retry = host(async () => { succeeded.resolve(); });
    await retry.worker.start(retry.handlers);
    await succeeded.promise;
    await retry.worker.stop();
    expect(await queueRow(input.receipt.key)).toBeUndefined();
  });

  test("another publisher skips a row locked by an in-flight publication", async () => {
    await stage();
    const entered = deferred();
    const release = deferred();
    const second = createDb(scratch.url);
    const first = publishJobOutboxBatch(handle.db, { publish: async () => { entered.resolve(); await release.promise; } });
    try {
      await Promise.race([entered.promise, first]);
      const competing = await publishJobOutboxBatch(second.db, { publish: async () => { throw new Error("Must not publish locked row"); } });
      expect(competing).toEqual({ count: 0, cursor: null });
    } finally {
      release.resolve();
      try { await first; } finally { await second.close(); }
    }
  });

  test("a disconnected leader releases its session lock for a follower", async () => {
    const isolated = createBackgroundJobPool({ connectionString: scratch.url, maxConnections: 1, report });
    const connection = await isolated.connect();
    const pid = (await connection.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
    const ended = new Promise<void>((resolve) => { connection.once("end", resolve); });
    connection.release();
    const key = Math.floor(Math.random() * 1_000_000);
    const leader = createPostgresReconciliationLeadership(isolated, key);
    const follower = createPostgresReconciliationLeadership(pool, key);
    try {
      expect(await leader.tryAcquire()).toBe(true);
      expect(await follower.tryAcquire()).toBe(false);
      await pool.query("select pg_terminate_backend($1)", [pid]);
      await ended;
      expect(await follower.tryAcquire()).toBe(true);
    } finally { await leader.release(); await follower.release(); await isolated.end(); }
  });
});
