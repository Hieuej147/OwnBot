// Adapted from Rakazo (packages/adapters/src/runs/wakeups/wakeup.ts), Apache-2.0. Modified by OwnBot contributors.
import { EventEmitter } from "node:events";
import { type BackgroundJobHandlers, type JobPublisher, type JobReceipt, type JobTransaction, type JobWorkerHost, type QueuedJob, JobReceiptSchema, QueuedJobSchema, type ReconciliationLeadership } from "@ownbot/adapter-kit";
import { Logger, makeWorkerUtils, run, type Runner, type WorkerUtils } from "graphile-worker";
import { Pool, type PoolClient } from "pg";

export type QueueLogSink = (record: { event: "queue.message" | "queue.failed"; level: string }) => void;

export function createBackgroundJobPool(input: { connectionString: string; maxConnections?: number; report: QueueLogSink }): Pool {
  const pool = new Pool({ connectionString: input.connectionString, max: input.maxConnections ?? 4 });
  const failed = () => input.report({ event: "queue.failed", level: "error" });
  pool.on("error", failed);
  pool.on("connect", (client) => { client.on("error", failed); });
  return pool;
}

/** Library messages, errors, and metadata may contain job payloads: never forward them. */
export function createQueueLogger(report: QueueLogSink): Logger {
  return new Logger(() => (level) => { report({ event: "queue.message", level }); });
}

export class GraphileJobPublisher implements JobPublisher {
  private utils: Promise<WorkerUtils> | undefined;
  private closed = false;

  constructor(private readonly pool: Pool, private readonly report: QueueLogSink) {}

  /** Initialize Graphile's schema without creating a business job (development reset/runbook). */
  async initialize(): Promise<void> { await this.getUtils(); }

  async enqueue(input: QueuedJob, options: { availableAt: Date; maxAttempts: number; ifMissing?: boolean }, transaction?: JobTransaction): Promise<void> {
    const envelope = QueuedJobSchema.parse(input);
    if (!Number.isFinite(options.availableAt.getTime()) || !Number.isInteger(options.maxAttempts) || options.maxAttempts < 1 || options.maxAttempts > 25) throw new Error("Invalid job options");
    const revisionFlag = `ownbot_revision_${envelope.receipt.revision}`;
    // Graphile serializes reviews for the same user across threads and worker processes.
    const queueName = envelope.job.name === "memory.review" ? `memory.review:${envelope.receipt.userId}` : undefined;
    if (transaction) {
      if (this.closed) throw new Error("Background job publisher is closed");
      if (options.ifMissing) {
        const [match] = await transaction`select exists(
          select 1 from graphile_worker.jobs where key = ${envelope.receipt.key} and flags ? ${revisionFlag}::text
        ) as present`;
        if (match?.present === true) return;
      }
      await transaction`select graphile_worker.add_job(
        ${envelope.job.name}::text, ${JSON.stringify(envelope)}::json, queue_name => ${queueName ?? null}::text,
        run_at => ${options.availableAt.toISOString()}::timestamptz, max_attempts => ${options.maxAttempts}::int,
        job_key => ${envelope.receipt.key}::text, flags => array[${revisionFlag}::text]
      )`;
      return;
    }
    const utils = await this.getUtils();
    if (options.ifMissing) {
      const present = await utils.withPgClient((client) => client.query<{ present: boolean }>("select exists(select 1 from graphile_worker.jobs where key = $1 and flags ? $2::text) as present", [envelope.receipt.key, revisionFlag]));
      if (present.rows[0]?.present) return;
    }
    await utils.addJob(envelope.job.name, envelope, {
      runAt: options.availableAt, maxAttempts: options.maxAttempts, jobKey: envelope.receipt.key, flags: [revisionFlag],
      ...(queueName === undefined ? {} : { queueName }),
    });
  }

  async cancel(input: JobReceipt, transaction?: JobTransaction): Promise<void> {
    const receipt = JobReceiptSchema.parse(input);
    if (!receipt.key.startsWith(`${receipt.userId}:`)) throw new Error("Job receipt scope mismatch");
    if (transaction) {
      if (this.closed) throw new Error("Background job publisher is closed");
      await transaction`select graphile_worker.remove_job(${receipt.key}::text)`;
      return;
    }
    const utils = await this.getUtils();
    await utils.withPgClient(async (client) => { await client.query("select graphile_worker.remove_job($1::text)", [receipt.key]); });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.utils) await (await this.utils).release();
  }

  private getUtils(): Promise<WorkerUtils> {
    if (this.closed) throw new Error("Background job publisher is closed");
    this.utils ??= (async () => {
      const utils = await makeWorkerUtils({ pgPool: this.pool, logger: createQueueLogger(this.report) });
      try { await utils.migrate(); return utils; }
      catch (error) { await utils.release(); throw error; }
    })();
    return this.utils;
  }
}

function pause(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => { resolve = settle; });
  return { promise, resolve };
}

export class GraphileJobWorkerHost implements JobWorkerHost {
  private runner: Runner | undefined;
  private starting: Promise<void> | undefined;
  private stopping = false;
  private finished: Promise<void> = Promise.resolve();
  private drainCheck: Promise<boolean> | undefined;
  private drainPause: { promise: Promise<void>; resolve(): void } | undefined;

  constructor(private readonly pool: Pool, private readonly options: {
    isCurrent(receipt: JobReceipt): Promise<boolean>;
    report: QueueLogSink;
    onFatal(): void;
    drain?: { isActive(): Promise<boolean>; defer(receipt: JobReceipt): Promise<void> };
    concurrency?: number;
    pollInterval?: number;
  }) {}

  get completion(): Promise<void> { return this.finished; }

  private checkDrain(): Promise<boolean> {
    return this.drainCheck ??= this.options.drain!.isActive().finally(() => { this.drainCheck = undefined; });
  }

  private resumeAcquisition() {
    this.drainPause?.resolve();
    this.drainPause = undefined;
  }

  /** The worker heartbeat wakes acquisition after the drain ends or expires. */
  async refreshDrain(): Promise<void> {
    if (this.drainPause && !await this.checkDrain()) this.resumeAcquisition();
  }

  async start(handlers: BackgroundJobHandlers): Promise<void> {
    if (this.starting) return this.starting;
    if (this.runner) return;
    this.stopping = false;
    this.starting = (async () => {
      const drain = this.options.drain;
      const events = new EventEmitter() as NonNullable<Parameters<typeof run>[0]["events"]>;
      let poolStopping = false;
      const stopWaiting = () => { poolStopping = true; this.resumeAcquisition(); };
      events.once("pool:gracefulShutdown", stopWaiting);
      events.once("pool:forcefulShutdown", stopWaiting);
      const waitForAcquisition = async () => {
        // Graphile evaluates forbiddenFlags before every fetch. Hold idle slots without
        // touching the runner or its active jobs, including at worker startup.
        while (!poolStopping) {
          if (!this.drainPause && !await this.checkDrain()) break;
          if (poolStopping) break;
          this.drainPause ??= pause();
          await this.drainPause.promise;
        }
        return null;
      };
      const taskList = Object.fromEntries(Object.keys(handlers).map((name) => [name, async (payload: unknown) => {
        try {
          const envelope = QueuedJobSchema.parse(payload);
          if (envelope.job.name !== name) throw new Error("Job name mismatch");
          if (!(await this.options.isCurrent(envelope.receipt))) return;
          if (drain && await drain.isActive()) {
            // Reoffer a fetch that crossed the drain boundary without consuming an outbox attempt.
            await drain.defer(envelope.receipt);
            return;
          }
          const handler = handlers[envelope.job.name] as (input: typeof envelope.job.payload, receipt: JobReceipt) => Promise<void>;
          await handler(envelope.job.payload, envelope.receipt);
        } catch {
          this.options.report({ event: "queue.failed", level: "error" });
          // Graphile persists last_error. Never let an arbitrary handler error persist secrets.
          throw new Error("Background job failed");
        }
      }]));
      this.runner = await run({
        pgPool: this.pool, taskList, logger: createQueueLogger(this.options.report), noHandleSignals: true, events,
        ...(drain ? { forbiddenFlags: waitForAcquisition } : {}),
        concurrency: this.options.concurrency ?? 4, pollInterval: this.options.pollInterval ?? 500,
        // The disabled batcher does not await completeJob; the enabled batcher flushes on stop.
        preset: { worker: { completeJobBatchDelay: 0, failJobBatchDelay: 0 } },
      });
      this.finished = this.runner.promise.then(() => {
        if (!this.stopping) throw new Error("Background worker stopped unexpectedly");
      }).catch(() => {
        if (this.stopping) return;
        this.options.report({ event: "queue.failed", level: "error" });
        this.options.onFatal();
        throw new Error("Background worker stopped unexpectedly");
      });
      // Observe immediately even before the composition root begins awaiting completion.
      void this.finished.catch(() => undefined);
    })();
    try { await this.starting; } finally { this.starting = undefined; }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.starting;
    try { await this.runner?.stop(); await this.finished; }
    finally { this.runner = undefined; }
  }
}

/** Leadership is held on a dedicated session, never returned to the pool while locked. */
export function createPostgresReconciliationLeadership(pool: Pool, lockId = 1): ReconciliationLeadership {
  const namespace = 1_330_112_066;
  let client: PoolClient | undefined;
  let onLost: (() => void) | undefined;
  return {
    async tryAcquire() {
      if (client) return true;
      const candidate = await pool.connect();
      try {
        const result = await candidate.query<{ acquired: boolean }>("select pg_try_advisory_lock($1::integer, $2::integer) as acquired", [namespace, lockId]);
        if (!result.rows[0]?.acquired) { candidate.release(); return false; }
        client = candidate;
        onLost = () => {
          if (client !== candidate) return;
          client = undefined;
          candidate.removeListener("error", onLost!);
          candidate.removeListener("end", onLost!);
          onLost = undefined;
          candidate.release(true);
        };
        candidate.on("error", onLost);
        candidate.on("end", onLost);
        return true;
      } catch (error) { candidate.release(true); throw error; }
    },
    async release() {
      const current = client;
      if (!current) return;
      client = undefined;
      if (onLost) { current.removeListener("error", onLost); current.removeListener("end", onLost); }
      onLost = undefined;
      let broken = false;
      try { await current.query("select pg_advisory_unlock($1::integer, $2::integer)", [namespace, lockId]); }
      catch (error) { broken = true; throw error; }
      finally { current.release(broken); }
    },
  };
}
