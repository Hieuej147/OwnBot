import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { DEV_USER_ID, type DatabaseHandle, type Db, createDb, ensureSingleUser } from "@ownbot/db";
import { seedBot } from "@ownbot/db/test-seed";
import { createApp } from "../app.ts";
import { createAppAuth } from "../auth/app-auth.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { redactedErrorMessage } from "@ownbot/runner/logging/redact.ts";

/**
 * Load test of the run event pipeline. Not run in CI.
 *
 *   EVENT_CHECKPOINT_MS=2000 tsx apps/server/src/scripts/load-stream.ts [--runs 50] [--seconds 10] [--rate 30]
 *
 * Creates a throwaway database ownbot_load_<random> on the server LOAD_ADMIN_URL names (default:
 * the docker compose Postgres, maintenance database "postgres"; only CREATE/DROP DATABASE run
 * there), applies the migrations, then posts --runs concurrent runs through app.fetch, each on
 * its own thread, and reads their SSE streams. The runtime emits --rate tokens per second for
 * --seconds seconds. Prints the xact_commit delta, events rows by type and emit→SSE latency
 * (p50/p95) as JSON, then drops the database. xact_commit counts every committed transaction,
 * read-only statements included; `appCalls` splits what the app started on its database handle:
 * explicit transactions, autocommit writes (insert/update/delete) and autocommit reads. Uses only APIs that main (ce62a4a) also has, so the
 * same file measures both.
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

export async function loadStream(options: { runs: number; seconds: number; rate: number; adminUrl: string }): Promise<LoadReport> {
  const database = `ownbot_load_${randomUUID().replaceAll("-", "")}`;
  assertLoadDatabaseName(database);
  const url = new URL(options.adminUrl);
  url.pathname = `/${database}`;
  const admin = createDb(options.adminUrl);
  await admin.db.execute(`create database ${database}`);
  try {
    const setup = createDb(url.toString());
    const [connected] = await setup.db.execute<{ name: string }>("select current_database() as name");
    assertLoadDatabaseName(connected!.name);
    await applyMigrations(setup);
    // The single-user mode: no session lookup in the measured requests, only the run's own work.
    const userId = DEV_USER_ID;
    await ensureSingleUser(setup.db);
    const bot = await seedBot(setup.db, { userId });
    await setup.close();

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

    // Stats of the setup connections are flushed when they exit; let them land first.
    await sleep(1500);
    const stats = createDb(url.toString());
    const before = await xactCommit(stats);
    const appDb = createDb(url.toString());
    const calls: AppCalls = { transactions: 0, writes: 0, reads: 0 };
    const app = createApp({ durable: false, db: countingDb(appDb.db, calls), runtime, auth: createAppAuth(appDb.db, { mode: "single_user", trustedOrigins: [LOAD_ORIGIN] }) });
    const latencies: number[] = [];
    let completedRuns = 0;
    const started = performance.now();
    await Promise.all(
      Array.from({ length: options.runs }, async () => {
        const threadId = randomUUID();
        const runId = randomUUID();
        const response = await app.fetch(
          new Request(`http://load.invalid/api/agents/${bot.id}/runs`, {
            method: "POST",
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
        await readSse(response.body, (frame) => {
          if (frame.type === "TEXT_MESSAGE_CONTENT" && frame.delta !== undefined) {
            const at = emittedAt.get(`${runId}:${frame.delta}`);
            if (at !== undefined) latencies.push(performance.now() - at);
          }
          if (frame.type === "RUN_FINISHED") completedRuns += 1;
        });
      }),
    );
    const wallSeconds = (performance.now() - started) / 1000;
    await appDb.close();
    await sleep(1500);
    const after = await xactCommit(stats);
    const rows = await stats.db.execute<{ type: string; count: string }>(
      "select type, count(*)::text as count from events group by type order by type",
    );
    await stats.close();

    const eventsByType = Object.fromEntries(rows.map((row) => [row.type, Number(row.count)]));
    const totalEvents = Object.values(eventsByType).reduce((sum, count) => sum + count, 0);
    latencies.sort((a, b) => a - b);
    const round = (value: number) => Math.round(value * 10) / 10;
    return {
      database,
      eventCheckpointMs: process.env.EVENT_CHECKPOINT_MS ?? "(unset)",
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
    await admin.db.execute(`drop database if exists ${database} with (force)`);
    await admin.close();
  }
}

async function main(): Promise<void> {
  const report = await loadStream({
    runs: option("runs", 50),
    seconds: option("seconds", 10),
    rate: option("rate", 30),
    adminUrl: process.env.LOAD_ADMIN_URL || DEFAULT_ADMIN_URL,
  });
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(redactedErrorMessage(error));
    process.exit(1);
  });
}
