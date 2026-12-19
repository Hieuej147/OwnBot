import { PROVIDER_RUN_ERROR_MESSAGES } from "@ownbot/contracts";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { and, desc, eq } from "drizzle-orm";
import { connect } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import {
  DEV_USER_ID,
  type DatabaseHandle,
  createDb,
  getLatestRunForThread,
  loadMessages,
  maxThreadSeq,
  schema,
} from "@ownbot/db";
import { type RunAttachment, RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createApp } from "@ownbot/server";
import { messageText } from "@ownbot/runner/executor/run-executor.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { type ScriptedTurns, type ScriptedStep, scriptTurns } from "../fixtures/scripted-turns.ts";
import { asUser, seedActor } from "@ownbot/testkit";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * When the client disconnects mid-stream, the run continues to `completed`
 * with the whole reply, and closing the socket detaches the request's listener (node-server cancels
 * the response body, which returns the run attachment).
 *
 * Real stack: Hono app + @hono/node-server (serve) + AiSdkLlmClient (via
 * createLlmClient) + loopback model-emulator. The client is a raw TCP socket closed after N
 * response bytes — exactly the `curl | head -c N` scenario. Loops over several N and several
 * delays to catch the race between closing the SSE stream and the run's writes.
 */

/** A registry that counts the attachments whose stream was closed before the run ended. */
class DetachCountingRegistry extends RunRegistry {
  detached = 0;

  override attach(threadId: string, userId: string): RunAttachment | null {
    const attachment = super.attach(threadId, userId);
    if (!attachment) return null;
    const { frames } = attachment;
    const close = frames.return!.bind(frames);
    let ended = false;
    const next = frames.next.bind(frames);
    frames.next = async () => {
      const result = await next();
      if (result.done) ended = true;
      return result;
    };
    frames.return = async () => {
      if (!ended) this.detached += 1;
      return close();
    };
    return attachment;
  }
}

const CHUNKS = Array.from({ length: 24 }, (_, index) => `chunk-${index}`);
const FULL_REPLY = CHUNKS.join("");

const enabled = process.env.VERIFY_DATABASE === "1";
let handle: DatabaseHandle;
let botId: string;
let emulator: ScriptedTurns;
let errorEmulator: ScriptedTurns;
let server: ServerType;
let errorServer: ServerType;
let port: number;
let errorPort: number;
let runs: DetachCountingRegistry;

async function waitForRunTerminal(threadId: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = await getLatestRunForThread(handle.db, { threadId });
    if (run && run.status !== "running") return run;
    if (Date.now() > deadline) {
      throw new Error(`run van o trang thai "${run?.status ?? "none"}" sau ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The stored RUN_ERROR frame of the thread's latest run, if any. */
async function storedRunError(threadId: string): Promise<{ message?: string; code?: string } | null> {
  const rows = await handle.db
    .select()
    .from(schema.events)
    .where(and(eq(schema.events.threadId, threadId), eq(schema.events.type, "RUN_ERROR")))
    .orderBy(desc(schema.events.seq))
    .limit(1);
  return (rows[0]?.payload as { message?: string; code?: string } | undefined) ?? null;
}

/** Sends a POST, closes the socket after `disconnectAfterBytes` bytes, and returns the HTTP status. */
function disconnectAfterBytes(input: {
  userId: string;
  botId: string;
  body: string;
  disconnectAfterBytes: number;
  targetPort: number;
}): Promise<number | undefined> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port: input.targetPort });
    let received = 0;
    let headersStart = "";
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      const status = /^HTTP\/1\.1 (\d{3}) /.exec(headersStart)?.[1];
      resolve(status === undefined ? undefined : Number(status));
    };
    socket.on("error", finish);
    socket.on("close", finish);
    socket.on("connect", () => {
      const header = [
        `POST /api/agents/${input.botId}/runs HTTP/1.1`,
        `Host: 127.0.0.1:${input.targetPort}`,
        "Content-Type: application/json",
        ...Object.entries(asUser(input.userId)).map(([name, value]) => `${name}: ${value}`),
        `Content-Length: ${Buffer.byteLength(input.body)}`,
        "",
        "",
      ].join("\r\n");
      socket.write(`${header}${input.body}`);
    });
    socket.on("data", (chunk: Buffer) => {
      if (headersStart.length < 13) headersStart += chunk.subarray(0, 13 - headersStart.length).toString("ascii");
      received += chunk.length;
      if (received >= input.disconnectAfterBytes) {
        socket.destroy();
      }
    });
  });
}

function buildBody(threadId: string, runId: string = crypto.randomUUID()): string {
  return JSON.stringify({
    threadId,
    runId,
    state: {},
    tools: [],
    context: [],
    forwardedProps: {},
    messages: [{ id: crypto.randomUUID(), role: "user", content: "hello" }],
  });
}

function streamSteps(count: number) {
  // Delay large enough (>0) to keep the stream going — the client always disconnects MID-stream, never
  // receives the whole stream before disconnecting (that is a legitimate completed case, not the bug).
  return Array.from({ length: count }, (_, index) => {
    const delayMs = [20, 40, 60, 100][index % 4]!;
    return {
      response: {
        kind: "stream" as const,
        chunks: CHUNKS,
        delayMs,
        usage: { prompt_tokens: 5, completion_tokens: 24, total_tokens: 29 },
      },
    };
  });
}

async function bootServer(steps: ScriptedStep[], registry?: RunRegistry): Promise<{
  emulator: ScriptedTurns;
  server: ServerType;
  port: number;
}> {
  const emu = scriptTurns(steps);
  const app = createApp({ durable: false,
    db: handle.db,
    runtime: framesOf(emu.runtime({ model: "emulator",
      timeoutMs: 5000, })),
    ...(registry ? { runs: registry } : {}),
  });
  const srv = await new Promise<ServerType>((resolve) => {
    const instance = serve({ fetch: app.fetch, port: 0 }, () => {
      resolve(instance);
    });
  });
  const address = srv.address();
  if (!address || typeof address === "string") throw new Error("thieu port cua server");
  return { emulator: emu, server: srv, port: address.port };
}

describe.skipIf(!enabled)("client disconnects mid-stream (real HTTP + real SDK)", () => {
  beforeAll(async () => {
    handle = createDb();
    await seedActor(handle.db, DEV_USER_ID);
    botId = (await seedBot(handle.db, { userId: DEV_USER_ID })).id;
    runs = new DetachCountingRegistry({ db: handle.db });
    const stream = await bootServer(streamSteps(60), runs);
    emulator = stream.emulator;
    server = stream.server;
    port = stream.port;
    const errorStack = await bootServer([
      {
        response: {
          kind: "error",
          status: 401,
          message: "Invalid key sk-test-secret-abc at https://openrouter.ai/api/v1/chat/completions",
        },
      },
    ]);
    errorEmulator = errorStack.emulator;
    errorServer = errorStack.server;
    errorPort = errorStack.port;
  });

  afterAll(async () => {
    await runs.drain();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      errorServer.close(() => resolve());
    });
    await emulator.stop();
    await errorEmulator.stop();
    await handle.close();
  });

  test("control: reads the whole stream → completed, full reply", async () => {
    const threadId = crypto.randomUUID();
    const response = await fetch(`http://127.0.0.1:${port}/api/agents/${botId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(DEV_USER_ID) },
      body: buildBody(threadId),
    });
    await response.text();
    expect(response.status).toBe(200);
    const run = await waitForRunTerminal(threadId);
    expect(run?.status).toBe("completed");
    const messages = await loadMessages(handle.db, { threadId, userId: DEV_USER_ID });
    const assistant = messages.find((m) => m.role === "assistant");
    expect(messageText(assistant?.content)).toBe(FULL_REPLY);
  });

  test(
    "disconnect after N bytes (several N, several delays) → the run still completes with the whole reply; the request detaches",
    async () => {
      // Control: measure total bytes and the offset of the first TEXT_MESSAGE_CONTENT.
      const controlThreadId = crypto.randomUUID();
      const controlResponse = await fetch(`http://127.0.0.1:${port}/api/agents/${botId}/runs`, {
        method: "POST",
        headers: { "content-type": "application/json", ...asUser(DEV_USER_ID) },
        body: buildBody(controlThreadId),
      });
      const controlText = await controlResponse.text();
      const totalBytes = Buffer.byteLength(controlText);
      const firstContentOffset = controlText.indexOf("TEXT_MESSAGE_CONTENT");
      const controlRun = await waitForRunTerminal(controlThreadId);
      expect(controlRun?.status).toBe("completed");

      // Limit N ≤ 0.6×total bytes: with delay ≥ 20ms/chunk, the client always disconnects
      // MID-stream (before receiving all of it), even for the largest N.
      const fractions = [0.02, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6];
      const absolute = [90, 200, 400, 600, 800, 1000, 1200];
      const bytesTargets = [
        ...fractions.map((fraction) => Math.max(20, Math.floor(totalBytes * fraction))),
        ...absolute,
      ];

      let iteration = 0;
      const detachedBefore = runs.detached;
      for (const target of bytesTargets) {
        iteration += 1;
        const label = `#${iteration} bytes=${target}/${totalBytes}`;
        const threadId = crypto.randomUUID();
        const status = await disconnectAfterBytes({
          userId: DEV_USER_ID,
          botId,
          body: buildBody(threadId),
          disconnectAfterBytes: target,
          targetPort: port,
        });
        expect(status, label).toBe(200);
        // The socket closed mid-stream: node-server cancels the body, which detaches the listener.
        await expect.poll(() => runs.detached - detachedBefore, { timeout: 5000 }).toBe(iteration);
        const run = await waitForRunTerminal(threadId);
        expect(run?.status, label).toBe("completed");
        const messages = await loadMessages(handle.db, { threadId, userId: DEV_USER_ID });
        const assistant = messages.find((m) => m.role === "assistant");
        expect(messageText(assistant?.content), label).toBe(FULL_REPLY);
      }
      expect(iteration).toBeGreaterThanOrEqual(20);
      expect(firstContentOffset).toBeGreaterThan(0);
    },
    240_000,
  );

  test(
    "disconnect at a random byte, connect again with a random `after`: the run from RUN_STARTED, once, folds to the whole reply",
    async () => {
      // Use a fresh send budget so the preceding disconnect cases do not affect this property.
      const userId = await seedActor(handle.db);
      const { id: reconnectBotId } = await seedBot(handle.db, { userId });
      // One thread for every case: earlier runs are finished runs `after` may skip or replay.
      const threadId = crypto.randomUUID();
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 20, max: 1200 }),
          fc.integer({ min: 0, max: 1500 }),
          fc.double({ min: 0, max: 1, noNaN: true }),
          async (cutAt, waitMs, afterFraction) => {
            const before = await maxThreadSeq(handle.db, { threadId, userId });
            const after = Math.floor(before * afterFraction);
            const runId = crypto.randomUUID();
            const status = await disconnectAfterBytes({
              userId, botId: reconnectBotId, body: buildBody(threadId, runId), disconnectAfterBytes: cutAt, targetPort: port,
            });
            expect(status).toBe(200);
            await new Promise((resolve) => setTimeout(resolve, waitMs));

            const response = await fetch(`http://127.0.0.1:${port}/api/threads/${threadId}/events?after=${after}`, {
              headers: { ...asUser(userId) },
            });
            expect(response.status).toBe(200);
            const frames = (await response.text())
              .split("\n\n")
              .flatMap((block) => block.split("\n").filter((line) => line.startsWith("data:")))
              .map((line) => JSON.parse(line.slice("data:".length).trim()) as { type: string; runId?: string; delta?: string });
            const starts = frames.flatMap((frame, index) => (frame.type === "RUN_STARTED" && frame.runId === runId ? [index] : []));
            expect(starts).toHaveLength(1);
            const run = frames.slice(starts[0]);
            expect(run.at(-1)).toMatchObject({ type: "RUN_FINISHED", runId });
            const text = run.filter((frame) => frame.type === "TEXT_MESSAGE_CONTENT").map((frame) => frame.delta).join("");
            expect(text).toBe(FULL_REPLY);
            expect((await waitForRunTerminal(threadId)).status).toBe("completed");
          },
        ),
        { numRuns: 12 },
      );
    },
    240_000,
  );

  test("provider error 401 → failed with a fixed message, leaks no key", async () => {
    const threadId = crypto.randomUUID();
    const response = await fetch(`http://127.0.0.1:${errorPort}/api/agents/${botId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(DEV_USER_ID) },
      body: buildBody(threadId),
    });
    expect(response.status).toBe(200);
    const run = await waitForRunTerminal(threadId);
    expect(run?.status).toBe("failed");
    const error = await storedRunError(threadId);
    expect(error).toMatchObject({ message: PROVIDER_RUN_ERROR_MESSAGES.signIn, code: "provider" });
    expect(JSON.stringify(error)).not.toContain("sk-test-secret");
  });
});
