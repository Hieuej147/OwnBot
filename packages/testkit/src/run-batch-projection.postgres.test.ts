import { afterAll, beforeAll, describe, expect, test } from "vitest";
import * as fc from "fast-check";
import { type Frame, coalesceDeltas, compareProjection, touchedMessageContents } from "@ownbot/core";
import {
  type Db,
  type ThreadEventInput,
  appendMessages,
  appendRunBatch,
  createRun,
  createThread,
  deleteUsersByIds,
  finishRun,
  loadMessages,
  loadThreadEvents,
} from "@ownbot/db";
import { type AgentHarness, createAgentHarness, seedActor } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * A run written as coalesced batches (appendRunBatch, and the pending batch of
 * appendMessages/finishRun) leaves messages rows equal to the projection of the log, wherever
 * the checkpoints cut the stream.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

const frame = (type: string, fields: Record<string, unknown> = {}): Frame => ({ type, ...fields });

/** What a run streams after RUN_STARTED: text, a tool call into it, its result, more text. */
function runFrames(texts: readonly string[]): Frame[] {
  const deltas = (messageId: string) => texts.map((delta) => frame("TEXT_MESSAGE_CONTENT", { messageId, delta }));
  return [
    frame("TEXT_MESSAGE_START", { messageId: "a1", role: "assistant" }),
    ...deltas("a1"),
    frame("TOOL_CALL_START", { toolCallId: "tc1", toolCallName: "search", parentMessageId: "a1" }),
    ...texts.map((delta) => frame("TOOL_CALL_ARGS", { toolCallId: "tc1", delta })),
    frame("TOOL_CALL_END", { toolCallId: "tc1" }),
    frame("TOOL_CALL_RESULT", { messageId: "t1", toolCallId: "tc1", content: "kết quả 😀", role: "tool" }),
    frame("TEXT_MESSAGE_END", { messageId: "a1" }),
    frame("TEXT_MESSAGE_START", { messageId: "a2", role: "assistant" }),
    ...deltas("a2"),
    frame("TEXT_MESSAGE_END", { messageId: "a2" }),
  ];
}

/**
 * Writes one run as the pipeline does: deltas and other frames wait in `pending`, flushed by
 * appendRunBatch at the given frame indexes; a frame inserting a message goes with the pending
 * batch through appendMessages; TOOL_CALL_END through appendRunBatch; RUN_FINISHED through finishRun.
 */
async function writeRun(db: Db, input: { userId: string; threadId: string; frames: Frame[]; flushAt: ReadonlySet<number> }) {
  const run = await createRun(db, { threadId: input.threadId, status: "running" });
  const scope = { threadId: input.threadId, userId: input.userId, runId: run.id };
  const project = touchedMessageContents;
  const logged = (frames: readonly Frame[]): ThreadEventInput[] =>
    frames.map((payload) => ({ runId: run.id, type: payload.type, payload }));
  let cursor: string | null = null;
  let pending: Frame[] = [];
  const take = () => {
    const batch = logged(coalesceDeltas(pending));
    pending = [];
    return batch;
  };
  const insert = async (id: string, role: "user" | "assistant" | "tool", content: unknown, frames: Frame[]) => {
    const result = await appendMessages(db, {
      threadId: input.threadId,
      userId: input.userId,
      parentId: cursor,
      messages: [{ id, role, content, runId: role === "user" ? null : run.id }],
      createdAt: new Date(),
      events: (inserted) => [
        ...logged(frames),
        ...inserted.map((linked) => ({
          runId: run.id,
          type: "ownbot.message.linked",
          payload: { type: "ownbot.message.linked", messageId: linked.id, parentId: linked.parentId },
        })),
      ],
      batch: { runId: run.id, pending: take(), project },
    });
    cursor = result.inserted.at(-1)?.id ?? cursor;
  };

  const userId = `u-${run.id}`;
  await insert(userId, "user", { text: "hỏi" }, [
    frame("RUN_STARTED", {
      threadId: input.threadId,
      runId: run.id,
      input: { threadId: input.threadId, runId: run.id, messages: [{ id: userId, role: "user", content: "hỏi" }] },
    }),
  ]);
  for (const [index, next] of input.frames.entries()) {
    switch (next.type) {
      case "TEXT_MESSAGE_START":
        await insert(next.messageId as string, "assistant", { text: "" }, [next]);
        break;
      case "TOOL_CALL_RESULT":
        await insert(next.messageId as string, "tool", { toolCallId: next.toolCallId, content: next.content }, [next]);
        break;
      case "TOOL_CALL_END":
        pending.push(next);
        expect((await appendRunBatch(db, { ...scope, pending: take(), project })).ok).toBe(true);
        break;
      default:
        pending.push(next);
        if (input.flushAt.has(index)) {
          expect((await appendRunBatch(db, { ...scope, pending: take(), project })).ok).toBe(true);
        }
    }
  }
  const finished = await finishRun(db, {
    ...scope,
    from: ["running"],
    to: "completed",
    finishedAt: new Date(),
    events: logged([frame("RUN_FINISHED", { threadId: input.threadId, runId: run.id, outcome: { type: "success" } })]),
    batch: { pending: take(), project },
  });
  expect(finished.ok).toBe(true);
}

describe.skipIf(!enabled)("coalesced batches keep messages equal to the log's projection", () => {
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

  async function compare(threadId: string) {
    const events = await loadThreadEvents(harness.db, { threadId, userId });
    const rows = await loadMessages(harness.db, { threadId, userId });
    return { comparison: compareProjection(events, rows), events, rows };
  }

  test("random checkpoint cuts, multilingual deltas", async () => {
    const texts = fc.array(fc.constantFrom("Xin ", "chào", "e", "̣", "日本語", "مرحبا", "😀", "👨‍👩‍👧", '{"q":', '"x"}'), {
      minLength: 1,
      maxLength: 12,
    });
    await fc.assert(
      fc.asyncProperty(texts, fc.uniqueArray(fc.nat(40), { maxLength: 6 }), async (deltas, cuts) => {
        const thread = await createThread(harness.db, { userId, botId });
        const frames = runFrames(deltas);
        await writeRun(harness.db, { userId, threadId: thread.id, frames, flushAt: new Set(cuts) });
        const { comparison, rows } = await compare(thread.id);
        expect(comparison.problems).toEqual([]);
        expect(comparison.compared).toBe(4);
        const joined = deltas.join("");
        expect(rows.find((row) => row.id === "a1")?.content).toEqual({
          text: joined,
          toolCalls: [{ id: "tc1", type: "function", function: { name: "search", arguments: joined } }],
        });
        expect(rows.find((row) => row.id === "a2")?.content).toEqual({ text: joined });
        expect(rows.find((row) => row.id === "t1")?.content).toEqual({ toolCallId: "tc1", content: "kết quả 😀" });
      }),
      { numRuns: 15 },
    );
  });

  test("no checkpoint at all: every delta goes with the next boundary, in fewer rows", async () => {
    const thread = await createThread(harness.db, { userId, botId });
    const frames = runFrames(["a", "b", "c"]);
    await writeRun(harness.db, { userId, threadId: thread.id, frames, flushAt: new Set() });
    const { comparison, events } = await compare(thread.id);
    expect(comparison.problems).toEqual([]);
    expect(events.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.payload)).toEqual([
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "abc" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a2", delta: "abc" },
    ]);
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
  });
});
