import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type AbstractAgent, compactEvents, defaultApplyEvents, transformChunks } from "@ag-ui/client";
import type { BaseEvent, Message, RunAgentInput } from "@ag-ui/core";
import { from, lastValueFrom, reduce, toArray } from "rxjs";
import * as fc from "fast-check";
import { type Frame, classifyFrame, compareProjection, touchedMessageContents } from "@ownbot/core";
import {
  type Db,
  type RunBatch,
  appendMessages,
  appendRunBatch,
  createRun,
  createThread,
  deleteUsersByIds,
  finishRun,
  loadMessages,
  loadThreadEvents,
} from "@ownbot/db";
import { type EventPipelineConfig, RunEventPipeline } from "@ownbot/runner/executor/event-pipeline.ts";
import { type LoggedEvent, loggedFrame, loggedMessageLinked, loggedRunStarted, toWireEvent } from "@ownbot/runner/agui/event-log.ts";
import { AG_UI_FIXTURES, type AgUiFixture } from "./agui-fixtures.ts";
import { type AgentHarness, createAgentHarness, seedActor } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * The streams of five AG-UI integrations (agui-fixtures.ts) go
 * through RunEventPipeline into Postgres, with batches cut at random points (random frame and
 * byte caps). What the log replays must fold to what was sent: compactEvents of both are equal
 * where compactEvents applies, folding both with the @ag-ui/client reducer gives the same messages
 * and state, and the projection of the log equals the messages rows.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

const INPUT: RunAgentInput = {
  threadId: "t",
  runId: "r",
  state: {},
  messages: [],
  tools: [],
  context: [],
  forwardedProps: {},
};

/** The messages and state a client holds after applying `frames` from an empty thread. */
async function fold(frames: readonly BaseEvent[]): Promise<{ messages: Message[]; state: unknown }> {
  const agent = { messages: [] } as unknown as AbstractAgent;
  return lastValueFrom(
    defaultApplyEvents(INPUT, from(frames), agent, []).pipe(
      reduce(
        (held, mutation) => ({ messages: mutation.messages ?? held.messages, state: mutation.state ?? held.state }),
        { messages: [] as Message[], state: {} as unknown },
      ),
    ),
  );
}

/** The frames OwnBot receives from the integration: *_CHUNK expanded by one transformChunks per run. */
async function sentFrames(fixture: AgUiFixture): Promise<BaseEvent[]> {
  if (!fixture.chunked) return fixture.frames;
  return lastValueFrom(from(fixture.frames).pipe(transformChunks(), toArray()));
}

/**
 * Writes one run's frames as the executor would (run-executor.ts): RUN_STARTED with the user
 * message, a frame inserting a message (TEXT_MESSAGE_START, a TOOL_CALL_START opening one,
 * TOOL_CALL_RESULT) through appendMessages, other boundaries through appendRunBatch, the
 * terminal through finishRun; delta and other frames through pipeline.emit. Returns what the
 * pipeline sent.
 */
async function pipeRun(
  db: Db,
  input: { userId: string; threadId: string; fixture: AgUiFixture; frames: readonly BaseEvent[]; config: EventPipelineConfig },
): Promise<BaseEvent[]> {
  const run = await createRun(db, { threadId: input.threadId, status: "running" });
  const scope = { threadId: input.threadId, userId: input.userId };
  const runId = run.id;
  const logged = (frames: readonly Frame[]) => frames.map((next) => loggedFrame(runId, next as BaseEvent));
  const batchOf = (pending: readonly Frame[]): RunBatch => ({ pending: logged(pending), project: touchedMessageContents });
  const received: BaseEvent[] = [];
  const halts: unknown[] = [];
  const pipeline = new RunEventPipeline({
    config: input.config,
    writeBatch: async (frames) => {
      const result = await appendRunBatch(db, { ...scope, runId, ...batchOf(frames) });
      return result.ok ? { lastSeq: result.events.at(-1)?.seq ?? 0 } : "fenced";
    },
    onHalt: (halt) => halts.push(halt),
  });
  pipeline.attach((next) => received.push(next));
  const opened = new Set<string>();
  let cursor: string | null = null;

  const insert = (message: { id: string; role: "user" | "assistant" | "tool" | "reasoning"; content: unknown }, frames: LoggedEvent[]) =>
    pipeline.commit(async (pending) => {
      const result = await appendMessages(db, {
        ...scope,
        parentId: cursor,
        messages: [{ ...message, runId: message.role === "user" ? null : runId }],
        createdAt: new Date(),
        events: (inserted) => [...frames, ...inserted.map((linked) => loggedMessageLinked(runId, linked))],
        batch: { runId, ...batchOf(pending) },
      });
      cursor = result.inserted.at(-1)?.id ?? cursor;
      opened.add(message.id);
      return result.events;
    });
  const boundary = (next: BaseEvent) =>
    pipeline.commit(async (pending) => {
      const result = await appendRunBatch(db, { ...scope, runId, ...batchOf([...pending, next as Frame]) });
      return result.ok ? result.events : "fenced";
    });

  for (const next of input.frames) {
    const fields = next as BaseEvent & Record<string, unknown>;
    switch (next.type) {
      case "RUN_STARTED": {
        const { id, content } = input.fixture.userMessage;
        await insert({ id, role: "user", content: { text: content } }, [
          loggedRunStarted(next, { threadId: input.threadId, runId, messages: [{ id, role: "user", content }] }),
        ]);
        break;
      }
      case "TEXT_MESSAGE_START": {
        const id = fields.messageId as string;
        if (opened.has(id)) await boundary(next);
        else await insert({ id, role: "assistant", content: { text: "" } }, logged([next as Frame]));
        break;
      }
      case "REASONING_MESSAGE_START":
        // As the executor: a reasoning message is a row from its start (its content is projected).
        await insert({ id: fields.messageId as string, role: "reasoning", content: { text: "" } }, logged([next as Frame]));
        break;
      case "TOOL_CALL_START": {
        const parent = typeof fields.parentMessageId === "string" ? fields.parentMessageId : undefined;
        const opensMessage = parent === undefined || !opened.has(parent);
        if (classifyFrame(next.type, { opensMessage }) === "boundary") {
          const id = parent ?? (fields.toolCallId as string);
          await insert({ id, role: "assistant", content: { text: "" } }, logged([next as Frame]));
        } else {
          await pipeline.emit(next);
        }
        break;
      }
      case "TOOL_CALL_RESULT":
        await insert(
          { id: fields.messageId as string, role: "tool", content: { toolCallId: fields.toolCallId, content: fields.content } },
          logged([next as Frame]),
        );
        break;
      case "RUN_FINISHED":
        await pipeline.commit(async (pending) => {
          const finished = await finishRun(db, {
            ...scope,
            runId,
            from: ["running"],
            to: "completed",
            finishedAt: new Date(),
            events: logged([next as Frame]),
            batch: batchOf(pending),
          });
          return finished.ok ? finished.events : "fenced";
        });
        pipeline.close();
        break;
      default:
        if (classifyFrame(next.type) === "boundary") await boundary(next);
        else await pipeline.emit(next);
    }
  }
  expect(halts).toEqual([]);
  return received;
}

describe.skipIf(!enabled)("AG-UI integration fixtures through the event pipeline (Postgres)", () => {
  let harness: AgentHarness;
  let userId: string;
  let botId: string;

  beforeAll(async () => {
    harness = createAgentHarness();
    userId = await seedActor(harness.db);
    botId = (await seedBot(harness.db, { userId })).id;
  });

  afterAll(async () => {
    if (!harness) return;
    await deleteUsersByIds(harness.db, [userId]);
    await harness.handle.close();
  });

  /** Random cut points: a frame cap of 1–6 and a byte cap of 64 B–2 KiB, no checkpoint timer. */
  const caps = fc.record({
    batchMaxFrames: fc.integer({ min: 1, max: 6 }),
    batchMaxBytes: fc.integer({ min: 64, max: 2048 }),
  });

  test.each(AG_UI_FIXTURES.map((fixture) => [fixture.name, fixture] as const))(
    "%s: the stored log folds to the stream sent, and projects to the messages rows",
    async (_name, fixture) => {
      const sent = await sentFrames(fixture);
      expect(sent.some((next) => next.type.endsWith("_CHUNK"))).toBe(false);
      const sentFold = await fold(sent);

      await fc.assert(
        fc.asyncProperty(caps, async ({ batchMaxFrames, batchMaxBytes }) => {
          const thread = await createThread(harness.db, { userId, botId });
          const received = await pipeRun(harness.db, {
            userId,
            threadId: thread.id,
            fixture,
            frames: sent,
            config: { checkpointMs: 0, batchMaxFrames, batchMaxBytes },
          });
          expect(received).toEqual(sent);

          const stored = await loadThreadEvents(harness.db, { threadId: thread.id, userId });
          const replayed = stored.map(toWireEvent).filter((next): next is BaseEvent => next !== null);
          const deltas = (frames: readonly BaseEvent[]) => frames.filter((next) => classifyFrame(next.type) === "delta").length;
          expect(deltas(replayed)).toBeLessThanOrEqual(deltas(sent));
          // Frames that are not deltas are stored one row each, in order.
          const others = (frames: readonly BaseEvent[]) => frames.filter((next) => classifyFrame(next.type) !== "delta");
          expect(others(replayed)).toEqual(others(sent));

          if (fixture.compactable) expect(compactEvents(replayed)).toEqual(compactEvents(sent));
          expect(await fold(replayed)).toEqual(sentFold);

          const rows = await loadMessages(harness.db, { threadId: thread.id, userId });
          const comparison = compareProjection(stored, rows);
          expect(comparison.problems).toEqual([]);
          expect(comparison.compared).toBe(rows.length);
        }),
        { numRuns: 8 },
      );
    },
  );

  test("the fixtures stream deltas that coalesce", async () => {
    for (const fixture of AG_UI_FIXTURES) {
      const thread = await createThread(harness.db, { userId, botId });
      const sent = await sentFrames(fixture);
      await pipeRun(harness.db, {
        userId,
        threadId: thread.id,
        fixture,
        frames: sent,
        config: { checkpointMs: 0, batchMaxFrames: 512, batchMaxBytes: 64 * 1024 },
      });
      const stored = await loadThreadEvents(harness.db, { threadId: thread.id, userId });
      const count = (type: string, frames: ReadonlyArray<{ type: string }>) => frames.filter((next) => next.type === type).length;
      expect(count("TEXT_MESSAGE_CONTENT", stored), fixture.name).toBeLessThan(count("TEXT_MESSAGE_CONTENT", sent));
    }
  });
});
