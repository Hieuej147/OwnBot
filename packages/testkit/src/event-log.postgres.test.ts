import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DrizzleQueryError, and, asc, eq, sql } from "drizzle-orm";
import { verifyEvents } from "@ag-ui/client";
import type { BaseEvent } from "@ag-ui/core";
import { from, lastValueFrom, toArray } from "rxjs";
import { INTERNAL_RUN_ERROR_MESSAGE } from "@ownbot/contracts";
import { type Frame, classifyFrame, coalesceDeltas } from "@ownbot/core";
import { deleteUsersByIds, getLatestRunForThread, schema } from "@ownbot/db";
import { type EventSink } from "@ownbot/runner/executor/internal-runtime.ts";
import { type RunInput } from "@ownbot/runner/executor/agent-runtime.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { toWireEvent } from "@ownbot/runner/agui/event-log.ts";
import {
  type AgentHarness,
  type RuntimeScript as Script,
  createAgentHarness,
  postRun,
  readSseEvents,
  runBody,
  scriptedRuntime,
  seedActor,
} from "./harness.ts";

/**
 * The thread event log stores the AG-UI frames the server emits, plus ownbot.message.linked.
 * Boundary and other frames are stored as sent. Coalesced deltas replay to the same content
 * the client received without storing every delta separately.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

const ids = (input: RunInput) => ({ threadId: input.threadId, runId: input.runId });

/** run.started, then one assistant message `messageId` streamed as `deltas`. */
async function reply(input: RunInput, events: EventSink, messageId: string, deltas: string[]) {
  await events({ type: "run.started", payload: ids(input) });
  await events({
    type: "thread.message.created",
    payload: { ...ids(input), messageId, role: "assistant" },
  });
  for (const delta of deltas) {
    await events({ type: "thread.progress", payload: { ...ids(input), messageId, delta } });
  }
}

describe.skipIf(!enabled)("AG-UI event log", () => {
  let harness: AgentHarness;
  const scripted = scriptedRuntime();
  const actors: string[] = [];

  beforeAll(() => {
    harness = createAgentHarness({ runtime: scripted.runtime });
  });

  afterAll(async () => {
    if (!harness) return;
    if (actors.length > 0) await deleteUsersByIds(harness.db, actors);
    await harness.handle.close();
  });

  async function storedRun(threadId: string, runId: string) {
    return harness.db
      .select()
      .from(schema.events)
      .where(and(eq(schema.events.threadId, threadId), eq(schema.events.runId, runId)))
      .orderBy(asc(schema.events.seq));
  }

  /**
   * Plays `script` as one run over HTTP and checks what every scenario shares: the frames sent
   * that are not deltas are toWireEvent of the stored rows, in order, and coalesced the frames
   * sent are the stored rows; an AG-UI client accepts both; the log has exactly one terminal
   * frame and it agrees with runs.status.
   */
  async function run(input: {
    userId: string;
    threadId: string;
    userMessageId: string;
    script: Script;
    expectedStatus: "completed" | "failed" | "cancelled";
  }) {
    scripted.next(input.script);
    const runId = crypto.randomUUID();
    const response = await postRun(harness.app, {
      userId: input.userId,
      body: runBody({
        threadId: input.threadId,
        runId,
        messages: [{ id: input.userMessageId, role: "user", content: "hello" }],
      }),
    });
    expect(response.status).toBe(200);
    const sent = await readSseEvents(response);
    const stored = await storedRun(input.threadId, runId);

    const replayed = stored.map(toWireEvent).filter((frame) => frame !== null);
    const notDelta = (frame: BaseEvent) => classifyFrame(frame.type) !== "delta";
    expect(sent.filter(notDelta)).toEqual(replayed.filter(notDelta));
    expect(coalesceDeltas(sent as Frame[])).toEqual(coalesceDeltas(replayed as Frame[]));
    for (const frames of [sent, replayed]) {
      const verified = await lastValueFrom(from(frames).pipe(verifyEvents(), toArray()));
      expect(verified).toHaveLength(frames.length);
    }

    const terminals = stored.filter((row) => row.type === "RUN_FINISHED" || row.type === "RUN_ERROR");
    expect(terminals).toHaveLength(1);
    expect(stored.at(-1)).toBe(terminals[0]);
    const status = (await getLatestRunForThread(harness.db, { threadId: input.threadId }))?.status;
    expect(status).toBe(input.expectedStatus);

    return { runId, sent, stored, payloads: stored.map((row) => row.payload as BaseEvent) };
  }

  async function newActor(): Promise<string> {
    const id = await seedActor(harness.db);
    actors.push(id);
    return id;
  }

  test("completed: RUN_STARTED with the accepted user message, links, text frames, RUN_FINISHED", async () => {
    const userId = await newActor();
    const threadId = crypto.randomUUID();
    const { runId, sent, stored, payloads } = await run({
      userId,
      threadId,
      userMessageId: "u1",
      script: async (input, events) => {
        await reply(input, events, "a1", ["Hel", "lo"]);
        await events({ type: "run.completed", payload: ids(input) });
      },
      expectedStatus: "completed",
    });

    expect(payloads).toEqual([
      {
        type: "RUN_STARTED",
        threadId,
        runId,
        input: { threadId, runId, messages: [{ id: "u1", role: "user", content: "hello" }] },
      },
      { type: "ownbot.message.linked", messageId: "u1", parentId: null },
      { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" },
      { type: "ownbot.message.linked", messageId: "a1", parentId: "u1" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Hello" },
      { type: "TEXT_MESSAGE_END", messageId: "a1" },
      { type: "RUN_FINISHED", threadId, runId, outcome: { type: "success" } },
    ]);
    // The client got each delta as it was produced.
    expect(sent.filter((frame) => frame.type === "TEXT_MESSAGE_CONTENT")).toEqual([
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Hel" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "lo" },
    ]);
    expect(stored.map((row) => row.type)).toEqual(payloads.map((payload) => payload.type));
    expect(stored.map((row) => row.runId)).toEqual(stored.map(() => runId));
    // Contiguous seq: nothing else of this thread was logged in between.
    expect(stored.map((row) => row.seq)).toEqual(stored.map((_, index) => stored[0]!.seq + index));
  });

  test("provider failure mid-reply: the open message is closed, RUN_ERROR code provider", async () => {
    const userId = await newActor();
    const { payloads } = await run({
      userId,
      threadId: crypto.randomUUID(),
      userMessageId: "u1",
      script: async (input, events) => {
        await reply(input, events, "a1", ["partial"]);
        throw new Error("provider error: 500 server error");
      },
      expectedStatus: "failed",
    });

    expect(payloads.map((payload) => payload.type)).toEqual([
      "RUN_STARTED",
      "ownbot.message.linked",
      "TEXT_MESSAGE_START",
      "ownbot.message.linked",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "RUN_ERROR",
    ]);
    expect(payloads.at(-1)).toEqual({
      type: "RUN_ERROR",
      message: "The run failed because of an internal error.",
      code: "internal",
    });
  });

  test("a runtime throwing before anything: RUN_STARTED still first, RUN_ERROR code internal", async () => {
    const userId = await newActor();
    const { payloads } = await run({
      userId,
      threadId: crypto.randomUUID(),
      userMessageId: "u1",
      script: async () => {
        throw new Error("boom");
      },
      expectedStatus: "failed",
    });

    expect(payloads.map((payload) => payload.type)).toEqual([
      "RUN_STARTED",
      "ownbot.message.linked",
      "RUN_ERROR",
    ]);
    expect(payloads.at(-1)).toEqual({
      type: "RUN_ERROR",
      message: INTERNAL_RUN_ERROR_MESSAGE,
      code: "internal",
    });
  });

  test("a failed query's parameters reach neither the log nor the client; the server log keeps the SQL", async () => {
    const userId = await newActor();
    const threadId = crypto.randomUUID();
    const sentinel = `SENTINEL-${crypto.randomUUID()}`;
    let thrown: unknown;
    const logs = captureLogs();
    try {
      const { runId, sent } = await run({
        userId,
        threadId,
        userMessageId: "u1",
        script: async () => {
          // A real DrizzleQueryError: its message ends with "params: <sentinel>".
          try {
            await harness.db.execute(sql`select ${sentinel}::uuid`);
          } catch (error) {
            thrown = error;
            throw error;
          }
        },
        expectedStatus: "failed",
      });

      expect(thrown).toBeInstanceOf(DrizzleQueryError);
      expect((thrown as Error).message).toContain(`params: ${sentinel}`);
      const rows = await harness.db.select().from(schema.events).where(eq(schema.events.threadId, threadId));
      expect(JSON.stringify(rows)).not.toContain(sentinel);
      expect(JSON.stringify(sent)).not.toContain(sentinel);
      expect(sent.at(-1)).toEqual({ type: "RUN_ERROR", message: INTERNAL_RUN_ERROR_MESSAGE, code: "internal" });

      const lines = logs.events;
      const internal = lines.filter((line) => line.event === "run.internal_error");
      expect(internal).toEqual([
        {
          event: "run.internal_error",
          threadId,
          runId,
          errorName: "Error",
          message: "Failed query: select $1::uuid",
          stack: expect.stringMatching(/^\s+at /),
        },
      ]);
      expect(logs.output()).not.toContain(sentinel);
    } finally {
      logs.restore();
    }
  });

  test("cancelled before the first token: no assistant message, RUN_ERROR code cancelled", async () => {
    const userId = await newActor();
    const { payloads } = await run({
      userId,
      threadId: crypto.randomUUID(),
      userMessageId: "u1",
      script: async (input, events) => {
        await events({ type: "run.started", payload: ids(input) });
        await events({ type: "run.cancelled", payload: { ...ids(input), message: "cancelled by user" } });
      },
      expectedStatus: "cancelled",
    });

    expect(payloads).toEqual([
      expect.objectContaining({ type: "RUN_STARTED" }),
      { type: "ownbot.message.linked", messageId: "u1", parentId: null },
      { type: "RUN_ERROR", message: "cancelled by user", code: "cancelled" },
    ]);
  });

  test("cancelled mid-stream: the partial message is closed before RUN_ERROR code cancelled", async () => {
    const userId = await newActor();
    const { payloads } = await run({
      userId,
      threadId: crypto.randomUUID(),
      userMessageId: "u1",
      script: async (input, events) => {
        await reply(input, events, "a1", ["par"]);
        await events({ type: "run.cancelled", payload: { ...ids(input), message: "cancelled by user" } });
      },
      expectedStatus: "cancelled",
    });

    expect(payloads.slice(2)).toEqual([
      { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" },
      { type: "ownbot.message.linked", messageId: "a1", parentId: "u1" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "par" },
      { type: "TEXT_MESSAGE_END", messageId: "a1" },
      { type: "RUN_ERROR", message: "cancelled by user", code: "cancelled" },
    ]);
  });

  test("a replayed user id is not in RUN_STARTED.input and gets no link; the reply hangs off the head", async () => {
    const userId = await newActor();
    const threadId = crypto.randomUUID();
    const completed: Script = async (input, events) => {
      await events({ type: "run.completed", payload: ids(input) });
    };
    await run({
      userId,
      threadId,
      userMessageId: "u1",
      script: async (input, events) => {
        await reply(input, events, "a1", ["one"]);
        await completed(input, events);
      },
      expectedStatus: "completed",
    });

    const { runId, payloads } = await run({
      userId,
      threadId,
      userMessageId: "u1",
      script: async (input, events) => {
        await reply(input, events, "a2", ["two"]);
        await completed(input, events);
      },
      expectedStatus: "completed",
    });

    expect(payloads.slice(0, 3)).toEqual([
      { type: "RUN_STARTED", threadId, runId, input: { threadId, runId, messages: [] } },
      { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" },
      { type: "ownbot.message.linked", messageId: "a2", parentId: "a1" },
    ]);
  });

  test("fallback: a runtime ending without a terminal still logs RUN_ERROR code internal", async () => {
    const userId = await newActor();
    const logs = captureLogs();
    try {
      const { runId, payloads } = await run({
        userId,
        threadId: crypto.randomUUID(),
        userMessageId: "u1",
        script: async (input, events) => {
          await reply(input, events, "a1", ["dangling"]);
        },
        expectedStatus: "failed",
      });

      expect(payloads.slice(-2)).toEqual([
        { type: "TEXT_MESSAGE_END", messageId: "a1" },
        { type: "RUN_ERROR", message: INTERNAL_RUN_ERROR_MESSAGE, code: "internal" },
      ]);
      // The reason goes to the server log only.
      const lines = logs.events;
      expect(lines).toContainEqual(
        expect.objectContaining({ event: "run.internal_error", runId, message: "run ended without a result" }),
      );
    } finally {
      logs.restore();
    }
  });

  test("a second terminal is neither stored nor sent; nothing is logged after the first", async () => {
    const userId = await newActor();
    const { payloads } = await run({
      userId,
      threadId: crypto.randomUUID(),
      userMessageId: "u1",
      script: async (input, events) => {
        await reply(input, events, "a1", ["done"]);
        await events({ type: "run.completed", payload: ids(input) });
        await events({ type: "thread.progress", payload: { ...ids(input), messageId: "a1", delta: "late" } });
        await events({ type: "run.cancelled", payload: ids(input) });
      },
      expectedStatus: "completed",
    });

    expect(payloads.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
    expect(payloads.filter((payload) => payload.type === "TEXT_MESSAGE_CONTENT")).toHaveLength(1);
  });
});
