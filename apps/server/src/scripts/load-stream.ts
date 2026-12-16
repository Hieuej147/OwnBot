import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createBackgroundJobPool, createPostgresReconciliationLeadership, GraphileJobPublisher, GraphileJobWorkerHost } from "@ownbot/adapters";
import { DEV_USER_ID, type DatabaseHandle, type Db, createDb, ensureSingleUser, isCurrentBackgroundJob } from "@ownbot/db";
import { seedBot } from "@ownbot/db/test-seed";
import { createApp } from "../app.ts";
import { createAppAuth } from "../auth/app-auth.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createLogger, setLogger } from "@ownbot/runner/logging/logger.ts";
import { redactedErrorMessage } from "@ownbot/runner/logging/redact.ts";
import { createJobReconciler } from "@ownbot/runner/services/background-jobs.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";

/**
 * Load test of the run event pipeline. The Postgres CI job compares durable checkpoints.
 *
 *   EVENT_CHECKPOINT_MS=2000 tsx apps/server/src/scripts/load-stream.ts [--runs 50] [--seconds 10] [--rate 30]
 *   tsx apps/server/src/scripts/load-stream.ts --durable --checkpoint-ms 25 --runs 8
 *
 * Creates a throwaway database ownbot_load_<random> on the server LOAD_ADMIN_URL names (default:
 * the docker compose Postgres, maintenance database "postgres"; only CREATE/DROP DATABASE run
 * there), applies the migrations, then posts --runs concurrent runs through app.fetch, each on
 * its own thread, and reads their SSE streams. The runtime emits --rate tokens per second for
 * --seconds seconds. Prints the xact_commit delta, events rows by type and emit→SSE latency
 * (p50/p95) as JSON, then drops the database. xact_commit counts every committed transaction,
 * read-only statements included. `appCallsPerRun` counts explicit transactions, autocommit
 * writes and autocommit reads through the measured database handles. Durable mode includes
 * the worker and outbox; Graphile's own connections are included only in xact_commit.
 */

const DEFAULT_ADMIN_URL = "postgres://postgres:postgres@localhost:5432/postgres";
const LOAD_DATABASE_PATTERN = /^ownbot_load_[0-9a-f]{32}$/;
const migrationsFolder = new URL("../../../../packages/db/drizzle/", import.meta.url);
const LOAD_ORIGIN = "http://load.invalid";

/** The only database names this script creates, migrates, loads and drops. */
export function assertLoadDatabaseName(name: string): void {
  if (!LOAD_DATABASE_PATTERN.test(name)) {
    throw new Error(`refusing to use database "${name}": only ownbot_load_<32 hex> is allowed`);
  }
}

function option(name: string, fallback: number): number {
  const flag = process.argv.indexOf(`--${name}`);
  const value = flag === -1 ? fallback : Number(process.argv[flag + 1]);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} must be a positive number`);
  return value;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Applies every migration in journal order, statement by statement (the drizzle file format). */
async function applyMigrations(handle: DatabaseHandle): Promise<void> {
  const journal = JSON.parse(readFileSync(new URL("meta/_journal.json", migrationsFolder), "utf8")) as {
    entries: Array<{ tag: string }>;
  };
  for (const { tag } of journal.entries) {
    const text = readFileSync(new URL(`${tag}.sql`, migrationsFolder), "utf8");
    for (const statement of text.split("--> statement-breakpoint")) {
      if (statement.trim()) await handle.db.execute(statement);
    }
  }
}

async function xactCommit(handle: DatabaseHandle): Promise<number> {
  const [row] = await handle.db.execute<{ commits: string }>(
    "select xact_commit::text as commits from pg_stat_database where datname = current_database()",
  );
  return Number(row!.commits);
}

/** What the app started on its database handle, outside transactions (a transaction counts once). */
interface AppCalls {
  transactions: number;
  writes: number;
  reads: number;
}

const WRITE_METHODS = new Set(["insert", "update", "delete"]);
const READ_METHODS = new Set(["select", "selectDistinct", "selectDistinctOn", "execute", "$count"]);

/** `db` counting the top-level calls the app makes on it. */
function countingDb(db: Db, calls: AppCalls): Db {
  return new Proxy(db, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof property !== "string" || typeof value !== "function") return value;
      if (property === "transaction") calls.transactions += 1;
      else if (WRITE_METHODS.has(property)) calls.writes += 1;
      else if (READ_METHODS.has(property)) calls.reads += 1;
      return value.bind(target);
    },
  });
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

/** Reads an SSE body, calling `onFrame` with each data frame as it arrives. */
async function readSse(body: ReadableStream<Uint8Array>, onFrame: (frame: { type: string; delta?: string }) => void) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end = buffer.indexOf("\n\n");
    while (end !== -1) {
      const line = buffer
        .slice(0, end)
        .split("\n")
        .find((candidate) => candidate.startsWith("data:"));
      buffer = buffer.slice(end + 2);
      if (line) onFrame(JSON.parse(line.slice("data:".length).trim()) as { type: string; delta?: string });
      end = buffer.indexOf("\n\n");
    }
  }
}

export interface LoadReport {
  database: string;
  mode: "in_process" | "durable";
  eventCheckpointMs: string;
  runs: number;
  tokensPerRun: number;
  completedRuns: number;
  xactCommitDelta: number;
  xactPerRun: number;
  /** Per run: transactions + autocommit writes (the write transactions), and autocommit reads. */
  appCallsPerRun: { writeTransactions: number; transactions: number; autocommitWrites: number; reads: number };
  eventsByType: Record<string, number>;
  eventsPerRun: number;
  latencyMs: { samples: number; p50: number; p95: number; max: number };
  wallSeconds: number;
}

async function startMeasuredWorker(input: { url: string; runtime: ReturnType<typeof framesOf>; checkpointMs: number; calls: AppCalls; abort: AbortController }) {
  const handle = createDb(input.url);
  const db = countingDb(handle.db, input.calls);
  const report = () => {};
  const pool = createBackgroundJobPool({ connectionString: input.url, report });
  const publisher = new GraphileJobPublisher(pool, report);
  const reconciler = createJobReconciler({ db, publisher, leadership: createPostgresReconciliationLeadership(pool) });
  const worker = createRunWorker({
    db, runtime: input.runtime, listen: handle.listen, runs: new RunRegistry({ db }),
    host: new GraphileJobWorkerHost(pool, { isCurrent: (receipt) => isCurrentBackgroundJob(db, receipt), report,
      concurrency: 8, onFatal: () => input.abort.abort() }),
    eventPipeline: { checkpointMs: input.checkpointMs, batchMaxBytes: 65_536, batchMaxFrames: 512 },
  });
  let timer: ReturnType<typeof setInterval> | undefined;
  const close = async () => {
    if (timer) clearInterval(timer);
    try { await reconciler.stop(); }
    finally {
      try { await worker.stop(); }
      finally {
        try { await publisher.close(); }
        finally { await Promise.all([pool.end(), handle.close()]); }
      }
    }
  };
  try {
    await publisher.initialize();
    await worker.start();
    timer = setInterval(() => { void reconciler.reconcile().catch(() => input.abort.abort()); }, 1000);
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}

export async function loadStream(options: { runs: number; seconds: number; rate: number; adminUrl: string; durable?: boolean; checkpointMs?: number }): Promise<LoadReport> {
  const checkpointMs = options.checkpointMs ?? 25;
  if (!Number.isSafeInteger(checkpointMs) || checkpointMs < 1) throw new Error("--checkpoint-ms must be a positive integer");
  const database = `ownbot_load_${randomUUID().replaceAll("-", "")}`;
  assertLoadDatabaseName(database);
  const url = new URL(options.adminUrl);
  url.pathname = `/${database}`;
  const admin = createDb(options.adminUrl);
  let created = false;
  try {
    await admin.db.execute(`create database ${database}`);
    created = true;
    const setup = createDb(url.toString());
    const userId = DEV_USER_ID;
    const bot = await (async () => {
      try {
        const [connected] = await setup.db.execute<{ name: string }>("select current_database() as name");
        assertLoadDatabaseName(connected!.name);
        await applyMigrations(setup);
        await ensureSingleUser(setup.db);
        return await seedBot(setup.db, { userId });
      } finally { await setup.close(); }
    })();

    const tokens = Math.round(options.rate * options.seconds);
    const interval = 1000 / options.rate;
    const emittedAt = new Map<string, number>();
    const runtime = framesOf({
      async run(input, events) {
        const ids = { threadId: input.threadId, runId: input.runId };
        const messageId = randomUUID();
        await events({ type: "thread.message.created", payload: { ...ids, messageId, role: "assistant" } });
        const start = performance.now();
        for (let index = 0; index < tokens; index += 1) {
          const wait = start + index * interval - performance.now();
          if (wait > 0) await sleep(wait);
          const delta = `w${index} `;
          emittedAt.set(`${input.runId}:${delta}`, performance.now());
          await events({ type: "thread.progress", payload: { ...ids, messageId, delta } });
        }
        await events({ type: "run.completed", payload: ids });
      },
    });

    const calls: AppCalls = { transactions: 0, writes: 0, reads: 0 };
    const abort = new AbortController();
    const stopWorker = options.durable ? await startMeasuredWorker({ url: url.toString(), runtime, calls, checkpointMs, abort }) : undefined;
    const appDb = createDb(url.toString());
    const stats = createDb(url.toString());
    const latencies: number[] = [];
    let completedRuns = 0;
    let before: number;
    let wallSeconds: number;
    try {
      // Stats of the setup connections are flushed when they exit; let them land first.
      await sleep(1500);
      before = await xactCommit(stats);
      Object.assign(calls, { transactions: 0, writes: 0, reads: 0 });
      const app = createApp({ durable: options.durable ?? false, db: countingDb(appDb.db, calls), runtime,
        listen: options.durable ? appDb.listen : undefined,
        auth: createAppAuth(appDb.db, { mode: "single_user", trustedOrigins: [LOAD_ORIGIN] }) });
      const started = performance.now();
      const runOne = async () => {
        const threadId = randomUUID();
        const runId = randomUUID();
        const response = await app.fetch(
          new Request(`http://load.invalid/api/agents/${bot.id}/runs`, {
            method: "POST",
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(600_000)]),
            headers: { "content-type": "application/json", origin: LOAD_ORIGIN },
            body: JSON.stringify({
              threadId,
              runId,
              state: {},
              tools: [],
              context: [],
              forwardedProps: {},
              messages: [{ id: randomUUID(), role: "user", content: "load" }],
            }),
          }),
        );
        if (response.status !== 200 || !response.body) throw new Error(`run failed to start: ${response.status}`);
        let nextToken = 0;
        let finished = false;
        await readSse(response.body, (frame) => {
          if (frame.type === "TEXT_MESSAGE_CONTENT" && frame.delta !== undefined) {
            const deliveredAt = performance.now();
            const pieces = frame.delta.match(/w\d+ /g) ?? [];
            if (finished || pieces.join("") !== frame.delta) throw new Error("Unexpected text in the measured stream");
            for (const piece of pieces) {
              const at = emittedAt.get(`${runId}:${piece}`);
              if (piece !== `w${nextToken} ` || at === undefined) throw new Error("A measured delta was missed, repeated or reordered");
              latencies.push(deliveredAt - at);
              nextToken += 1;
            }
          }
          if (frame.type === "RUN_ERROR") throw new Error("A measured run failed");
          if (frame.type === "RUN_FINISHED") {
            if (finished || nextToken !== tokens) throw new Error("Unexpected completion in the measured stream");
            finished = true;
          }
        });
        if (!finished) throw new Error("The measured stream closed before completion");
        completedRuns += 1;
      };
      await Promise.all(Array.from({ length: options.runs }, runOne));
      wallSeconds = (performance.now() - started) / 1000;
      if (completedRuns !== options.runs || latencies.length !== options.runs * tokens) {
        throw new Error("The benchmark did not observe every run and emitted delta");
      }
    } catch (error) {
      abort.abort();
      await stats.close();
      throw error;
    } finally {
      try {
        try { await stopWorker?.(); }
        finally { await appDb.close(); }
      } catch (error) {
        await stats.close();
        throw error;
      }
    }
    await sleep(1500);
    const [after, rows] = await (async () => {
      try {
        return [await xactCommit(stats), await stats.db.execute<{ type: string; count: string }>(
          "select type, count(*)::text as count from events group by type order by type",
        )] as const;
      } finally { await stats.close(); }
    })();

    const eventsByType = Object.fromEntries(rows.map((row) => [row.type, Number(row.count)]));
    const totalEvents = Object.values(eventsByType).reduce((sum, count) => sum + count, 0);
    latencies.sort((a, b) => a - b);
    const round = (value: number) => Math.round(value * 10) / 10;
    return {
      database,
      mode: options.durable ? "durable" : "in_process",
      eventCheckpointMs: options.durable ? String(checkpointMs) : process.env.EVENT_CHECKPOINT_MS ?? "(unset)",
      runs: options.runs,
      tokensPerRun: tokens,
      completedRuns,
      xactCommitDelta: after - before,
      xactPerRun: round((after - before) / options.runs),
      appCallsPerRun: {
        writeTransactions: round((calls.transactions + calls.writes) / options.runs),
        transactions: round(calls.transactions / options.runs),
        autocommitWrites: round(calls.writes / options.runs),
        reads: round(calls.reads / options.runs),
      },
      eventsByType,
      eventsPerRun: round(totalEvents / options.runs),
      latencyMs: {
        samples: latencies.length,
        p50: round(percentile(latencies, 50)),
        p95: round(percentile(latencies, 95)),
        max: round(latencies.at(-1) ?? Number.NaN),
      },
      wallSeconds: round(wallSeconds),
    };
  } finally {
    try { if (created) await admin.db.execute(`drop database if exists ${database} with (force)`); }
    finally { await admin.close(); }
  }
}

async function main(): Promise<void> {
  const report = await loadStream({
    runs: option("runs", 50),
    seconds: option("seconds", 10),
    rate: option("rate", 30),
    durable: process.argv.includes("--durable"),
    checkpointMs: option("checkpoint-ms", 25),
    adminUrl: process.env.LOAD_ADMIN_URL || DEFAULT_ADMIN_URL,
  });
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Keep the benchmark report on stdout and send the redacted application logs to stderr.
  setLogger(createLogger({ sink: { write: (record) => { process.stderr.write(`${JSON.stringify(record)}\n`); } } }));
  main().catch((error: unknown) => {
    console.error(redactedErrorMessage(error));
    process.exit(1);
  });
}
