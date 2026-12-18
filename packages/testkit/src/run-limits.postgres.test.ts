import type { BaseEvent } from "@ag-ui/core";
import { serve, type ServerType } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { IDLE_TIMEOUT_RUN_ERROR_MESSAGE, TIMEOUT_RUN_ERROR_MESSAGE } from "@ownbot/contracts";
import { type DatabaseHandle, createDb, createThread, deleteUsersByIds, getLatestRunForThread, loadMessages } from "@ownbot/db";
import { type AgentRuntime } from "@ownbot/runner/executor/agent-runtime.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createApp, shutdownServer } from "@ownbot/server";
import { messageText, startRun } from "@ownbot/runner/executor/run-executor.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { runBody, seedActor, sseEvents } from "./index.ts";
import { asUser } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * A run past RUN_MAX_DURATION_MS fails "timeout"; on shutdown every run
 * is stopped and fails "interrupted" with its pending frames written, and the connections still
 * open are closed. Real HTTP server (@hono/node-server).
 */

const enabled = process.env.VERIFY_DATABASE === "1";
const PIPELINE = { checkpointMs: 0, batchMaxBytes: 64 * 1024, batchMaxFrames: 512 };

async function listen(app: ReturnType<typeof createApp>): Promise<{ server: ServerType; url: string }> {
  const server = await new Promise<ServerType>((resolve) => {
    const instance = serve({ fetch: app.fetch, port: 0 }, () => resolve(instance));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server has no port");
  return { server, url: `http://127.0.0.1:${address.port}` };
}

/** Reads frames until `until` matches one; returns those read and the rest of the stream. */
async function readUntil(stream: AsyncGenerator<BaseEvent>, until: (frame: BaseEvent) => boolean): Promise<BaseEvent[]> {
  const frames: BaseEvent[] = [];
  for (;;) {
    const next = await stream.next();
    if (next.done) return frames;
    frames.push(next.value);
    if (until(next.value)) return frames;
  }
}

async function rest(stream: AsyncGenerator<BaseEvent>): Promise<BaseEvent[]> {
  const frames: BaseEvent[] = [];
  try {
    for await (const frame of stream) frames.push(frame);
  } catch {
    // The connection was closed under the stream.
  }
  return frames;
}

describe.skipIf(!enabled)("run time limit and shutdown (Postgres, real HTTP)", () => {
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

  async function makeActor(): Promise<string> {
    const id = await seedActor(handle.db);
    actors.push(id);
    return id;
  }

  const post = (url: string, userId: string, botId: string, threadId: string) =>
    fetch(`${url}/api/agents/${botId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "hi" }] }),
    });

  test.each([
    ["total", { maxDurationMs: 600 }, TIMEOUT_RUN_ERROR_MESSAGE],
    ["idle", { idleTimeoutMs: 600 }, IDLE_TIMEOUT_RUN_ERROR_MESSAGE],
  ] as const)("the %s deadline writes a fixed timeout message and keeps the partial reply", async (_limit, limits, message) => {
    const realSetTimeout = globalThis.setTimeout;
    let deadline!: () => void;
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (ms === 600) {
        deadline = () => callback(...args);
        return realSetTimeout(() => {}, 0);
      }
      return realSetTimeout(callback, ms, ...args);
    }) as typeof setTimeout);
    let aborted = false;
    const runs = new RunRegistry({ db: handle.db, ...limits });
    const runtime = framesOf({ async run(input, emit) {
      const { threadId, runId } = input;
      await emit({ type: "thread.progress", payload: { threadId, runId, messageId: "partial", delta: "a" } });
      if (!input.signal?.aborted) await new Promise<void>((resolve) => input.signal?.addEventListener("abort", () => resolve(), { once: true }));
      aborted = input.signal?.aborted === true;
      await emit({ type: "run.cancelled", payload: { threadId, runId } });
    } });
    const { server, url } = await listen(createApp({ durable: false, db: handle.db, runtime, runs }));
    try {
      const userId = await makeActor();
      const botId = (await seedBot(handle.db, { userId })).id;
      const threadId = crypto.randomUUID();
      const stream = sseEvents(await post(url, userId, botId, threadId));
      const prefix = await readUntil(stream, (frame) => frame.type === "TEXT_MESSAGE_CONTENT");
      expect(deadline).toBeTypeOf("function");
      deadline();
      const frames = [...prefix, ...await rest(stream)];
      expect(frames.at(-1)).toEqual({ type: "RUN_ERROR", code: "timeout", message });
      await runs.drain();
      expect((await getLatestRunForThread(handle.db, { threadId }))?.status).toBe("failed");
      const reply = messageText((await loadMessages(handle.db, { threadId, userId })).find((m) => m.role === "assistant")?.content);
      expect(reply).toBe("a");
      expect(aborted).toBe(true);
    } finally {
      deadline?.();
      await runs.drain();
      await new Promise((resolve) => server.close(resolve));
      timer.mockRestore();
    }
  });

  test("server.close alone waits while an SSE stream is open; closeAllConnections ends it", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const runtime: AgentRuntime = framesOf({
      async run({ threadId, runId }, events) {
        await held;
        await events({ type: "run.completed", payload: { threadId, runId } });
      },
    });
    const runs = new RunRegistry({ db: handle.db });
    const { server, url } = await listen(createApp({ durable: false, db: handle.db, runtime, runs }));
    const userId = await makeActor();
    const botId = (await seedBot(handle.db, { userId })).id;
    const stream = sseEvents(await post(url, userId, botId, crypto.randomUUID()));
    expect((await stream.next()).value).toMatchObject({ type: "RUN_STARTED" });

    let closed = false;
    server.close(() => (closed = true));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(closed).toBe(false);
    if (!("closeAllConnections" in server)) throw new Error("serve() did not return a node:http server");
    server.closeAllConnections();
    await expect.poll(() => closed, { timeout: 2000 }).toBe(true);
    await rest(stream);
    release();
    await runs.drain();
  });

  test("shutdown: every run fails interrupted with its pending frames; a run ignoring the stop has its connection closed after the grace", async () => {
    let releaseStubborn!: () => void;
    const stubborn = new Promise<void>((resolve) => (releaseStubborn = resolve));
    const stubbornThreads = new Set<string>();
    // Streams "a", "b", "c" (pending in memory: checkpoints off), then waits to be stopped. On a
    // stubborn thread it ignores the stop until released.
    const runtime: AgentRuntime = framesOf({
      async run({ threadId, runId, signal }, events) {
        const messageId = crypto.randomUUID();
        await events({ type: "thread.message.created", payload: { threadId, runId, messageId, role: "assistant" } });
        for (const delta of ["a", "b", "c"]) await events({ type: "thread.progress", payload: { threadId, runId, messageId, delta } });
        if (!signal!.aborted) await new Promise((resolve) => signal!.addEventListener("abort", resolve, { once: true }));
        if (stubbornThreads.has(threadId)) await stubborn;
        await events({ type: "run.cancelled", payload: { threadId, runId, message: "cancelled by user" } });
      },
    });
    const runs = new RunRegistry({ db: handle.db });
    const { server, url } = await listen(createApp({ durable: false, db: handle.db, runtime, runs, eventPipeline: PIPELINE }));
    const userId = await makeActor();
    const bot = await seedBot(handle.db, { userId });
    const polite = crypto.randomUUID();
    const late = crypto.randomUUID();
    stubbornThreads.add(late);
    const politeStream = sseEvents(await post(url, userId, bot.id, polite));
    const lateStream = sseEvents(await post(url, userId, bot.id, late));
    const isThird = (frame: BaseEvent) => frame.type === "TEXT_MESSAGE_CONTENT" && (frame as BaseEvent & { delta: string }).delta === "c";
    await readUntil(politeStream, isThird);
    await readUntil(lateStream, isThird);

    const started = Date.now();
    await shutdownServer({ server, runs, graceMs: 400 });
    expect(Date.now() - started).toBeLessThan(5000);

    const politeRest = await rest(politeStream);
    expect(politeRest.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "interrupted" });
    expect((await getLatestRunForThread(handle.db, { threadId: polite }))?.status).toBe("failed");
    expect(messageText((await loadMessages(handle.db, { threadId: polite, userId })).find((m) => m.role === "assistant")?.content)).toBe("abc");
    // The stubborn run's connection was closed with no terminal; the run still plays.
    expect((await rest(lateStream)).some((frame) => frame.type === "RUN_ERROR" || frame.type === "RUN_FINISHED")).toBe(false);
    expect(runs.isRunning(late)).toBe(true);

    // A run begun while shutting down is stopped at once.
    const fresh = await createThread(handle.db, { userId, botId: bot.id });
    await startRun({ db: handle.db, runtime, runs, eventPipeline: PIPELINE }, { actorId: userId, bot, thread: fresh, runId: crypto.randomUUID(), userMessages: [] });

    releaseStubborn();
    await runs.drain();
    for (const threadId of [late, fresh.id]) {
      expect((await getLatestRunForThread(handle.db, { threadId }))?.status, threadId).toBe("failed");
    }
  });
});
