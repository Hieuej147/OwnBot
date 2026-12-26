import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { EventType } from "@ag-ui/core";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createThread } from "@ownbot/db";
import { createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { seedBot } from "@ownbot/db/test-seed";
import { isVisibleRunFrame } from "@ownbot/runner/logging/run-metrics.ts";
import { asUser, runBody, seedActor, sseEvents } from "../harness.ts";
import { TEST_AUTH_ENV } from "../test-auth-env.ts";
import { testDatabaseUrl } from "../test-database.ts";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const levels = [50, 100, 200];
const children: ChildProcess[] = [];

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try { await exited; } finally { clearTimeout(watchdog); }
}

async function start(kind: "api" | "worker", args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, ["--import", "tsx", ...args], {
    cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);

  let resolve!: (value: { port?: number; metrics: number }) => void;
  let reject!: (error: Error) => void;
  const readiness = new Promise<{ port?: number; metrics: number }>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  let port: number | undefined;
  let metrics: number | undefined;
  let ready = false;
  function observe(line: string) {
    if (!line.startsWith("{")) return;
    let entry: { event?: string; port?: number };
    try { entry = JSON.parse(line) as typeof entry; } catch { return; }
    if (entry.event === "metrics.listening") metrics = entry.port;
    if (entry.event === "server.listening") { port = entry.port; ready = true; }
    if (entry.event === "worker.ready") ready = true;
    if (ready && metrics !== undefined) resolve({ port, metrics });
    if (entry.event === "metrics.failed" && metrics === undefined) reject(new Error(`${kind} metrics listener failed`));
  }
  createInterface({ input: child.stdout }).on("line", observe);
  createInterface({ input: child.stderr }).on("line", observe);
  child.once("error", reject);
  child.once("exit", (code) => reject(new Error(`${kind} exited before readiness (status ${code})`)));
  const watchdog = setTimeout(() => reject(new Error(`${kind} startup timed out`)), 30_000);
  try { return await readiness; } finally { clearTimeout(watchdog); }
}

async function scrape(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/metrics`, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`Metrics scrape returned ${response.status}`);
  const values = new Map<string, number>();
  for (const line of (await response.text()).split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const [name, value] = line.split(" ");
    if (name && value !== undefined) values.set(name, Number(value));
  }
  return values;
}

function summarizeMetrics(before: Map<string, number>, after: Map<string, number>) {
  const summary: Record<string, { samples: number; mean: number; p95UpperBound: number | string }> = {};
  for (const [key, count] of after) {
    if (!key.endsWith("_count")) continue;
    const samples = count - (before.get(key) ?? 0);
    if (samples <= 0) continue;
    const name = key.slice(0, -"_count".length);
    const sum = `${name}_sum`;
    const bound = [...after].find(([bucket, cumulative]) =>
      bucket.startsWith(`${name}_bucket{`) && cumulative - (before.get(bucket) ?? 0) >= samples * 0.95)?.[0];
    const upper = bound?.match(/le="([^"]+)"/)?.[1];
    summary[name] = {
      samples,
      mean: ((after.get(sum) ?? 0) - (before.get(sum) ?? 0)) / samples,
      p95UpperBound: upper === "+Inf" || upper === undefined ? "above largest bucket" : Number(upper),
    };
  }
  return summary;
}

function percentiles(samples: number[]) {
  samples.sort((a, b) => a - b);
  const at = (fraction: number) => samples.length ? Math.round(samples[Math.ceil(samples.length * fraction) - 1]!) : null;
  return { samples: samples.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

async function turn(origin: string, { userId, botId, threadId }: { userId: string; botId: string; threadId: string }) {
  const start = performance.now();
  const response = await fetch(`${origin}/api/agents/${botId}/runs`, {
    method: "POST", headers: { ...asUser(userId), "content-type": "application/json" },
    body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "S0 benchmark turn" }] }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Turn submission returned ${response.status}`);
  }
  let firstFrameMs: number | undefined;
  for await (const frame of sseEvents(response)) {
    if (firstFrameMs === undefined && isVisibleRunFrame(frame)) firstFrameMs = performance.now() - start;
    if (frame.type === EventType.RUN_ERROR) throw new Error("Fake turn failed");
    if (frame.type === EventType.RUN_FINISHED) {
      if (firstFrameMs === undefined) throw new Error("Fake turn ended without visible content");
      return { firstFrameMs, totalMs: performance.now() - start };
    }
  }
  throw new Error("Turn stream closed without a terminal frame");
}

async function main() {
  const database = new URL(testDatabaseUrl());
  if (!["localhost", "127.0.0.1", "[::1]"].includes(database.hostname) ||
      !["postgres:", "postgresql:"].includes(database.protocol) || database.search) {
    throw new Error("Use a local TEST_DATABASE_URL without query parameters for the S0 harness");
  }
  process.env.DATABASE_URL = database.href;
  const dir = await mkdtemp(join(tmpdir(), "ownbot-s0-"));
  const fake = createServer(async (request, response) => {
    for await (const _chunk of request) { /* Drain the synthetic prompt. */ }
    response.end(JSON.stringify({ response: { kind: "stream", chunks: ["Fake", " response."] } }));
  });
  let scratch: Awaited<ReturnType<typeof createScratchDatabase>> | undefined;
  try {
    scratch = await createScratchDatabase();
    const { db } = scratch.handle;
    await migrate(db, { migrationsFolder });
    const actors = [];
    for (let i = 0; i < Math.max(...levels); i++) {
      const userId = await seedActor(db);
      const { id: botId } = await seedBot(db, { userId });
      const { id: threadId } = await createThread(db, { userId, botId });
      actors.push({ userId, botId, threadId });
    }

    fake.listen(0, "127.0.0.1");
    await once(fake, "listening");
    const address = fake.address();
    if (!address || typeof address === "string") throw new Error("Fake provider did not listen");
    const env = {
      PATH: process.env.PATH, NODE_ENV: "test", DATABASE_URL: scratch.url, ARTIFACTS_DIR: dir,
      ...TEST_AUTH_ENV, PORT: "0", METRICS_PORT: "0", LOG_LEVEL: "info", LOG_COLOR: "off", THREAD_TITLES: "off",
    };
    const [api, worker] = await Promise.all([
      start("api", ["--input-type=module", "--eval",
        'import { startServer } from "./apps/server/src/index.ts"; await startServer("127.0.0.1");'], env),
      start("worker", ["packages/testkit/fixtures/scripted-worker.ts", `http://127.0.0.1:${address.port}`], env),
    ]);
    for (const concurrency of levels) {
      const [beforeApi, beforeWorker] = await Promise.all([scrape(api.metrics), scrape(worker.metrics)]);
      const observedPeaks = { queuedRuns: 0, oldestQueuedSeconds: 0, sseConnections: 0 };
      let sample: Promise<void> | undefined;
      const timer = setInterval(() => {
        sample ??= scrape(api.metrics).then((values) => {
          observedPeaks.queuedRuns = Math.max(observedPeaks.queuedRuns, values.get("ownbot_run_queue_depth") ?? 0);
          observedPeaks.oldestQueuedSeconds = Math.max(observedPeaks.oldestQueuedSeconds, values.get("ownbot_run_queue_oldest_seconds") ?? 0);
          observedPeaks.sseConnections = Math.max(observedPeaks.sseConnections, values.get("ownbot_sse_connections") ?? 0);
        }, () => {}).finally(() => { sample = undefined; });
      }, 250);
      const results = await Promise.allSettled(actors.slice(0, concurrency).map((actor) => turn(`http://127.0.0.1:${api.port}`, actor)));
      clearInterval(timer);
      await sample;
      const [afterApi, afterWorker] = await Promise.all([scrape(api.metrics), scrape(worker.metrics)]);
      const completed = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      process.stdout.write(JSON.stringify({
        concurrency, completed: completed.length, failed: concurrency - completed.length,
        firstFrameMs: percentiles(completed.map(({ firstFrameMs }) => firstFrameMs)),
        totalMs: percentiles(completed.map(({ totalMs }) => totalMs)),
        observedPeaks,
        api: summarizeMetrics(beforeApi, afterApi), worker: summarizeMetrics(beforeWorker, afterWorker),
      }) + "\n");
      if (completed.length !== concurrency) {
        process.exitCode = 1;
        const failures = results.flatMap((result) => result.status === "rejected" ? [String(result.reason)] : []);
        process.stderr.write([...new Set(failures)].join("\n") + "\n");
      }
    }
  } finally {
    await Promise.allSettled(children.map(stop));
    fake.closeAllConnections();
    await new Promise<void>((resolve) => fake.close(() => resolve()));
    try { await scratch?.drop(); } finally { await rm(dir, { recursive: true, force: true }); }
  }
}

await main();
