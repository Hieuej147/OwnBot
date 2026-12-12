import { type AbstractAgent, defaultApplyEvents } from "@ag-ui/client";
import type { BaseEvent, Message, RunAgentInput } from "@ag-ui/core";
import { type Frame, coalesceDeltas } from "@ownbot/core";
import * as fc from "fast-check";
import { from, lastValueFrom, reduce } from "rxjs";
import { describe, expect, test } from "vitest";

/**
 * Uses the @ag-ui/client 0.0.59 reducer as the test oracle for coalesceDeltas. Folding the
 * coalesced batches gives the messages and state that folding the original frames gives,
 * gives, for the delta types projectMessages does not read (reasoning, state, activity) too.
 */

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
async function fold(frames: readonly Frame[]): Promise<{ messages: Message[]; state: unknown }> {
  const agent = { messages: [] } as unknown as AbstractAgent;
  return lastValueFrom(
    defaultApplyEvents(INPUT, from(frames as BaseEvent[]), agent, []).pipe(
      reduce(
        (held, mutation) => ({
          messages: mutation.messages ?? held.messages,
          state: mutation.state ?? held.state,
        }),
        { messages: [] as Message[], state: {} as unknown },
      ),
    ),
  );
}

const FRAGMENTS = ["Xin ", "chào", "e", "̣", "日本語", "مرحبا", "😀", "\uD83D", "\uDE00", "👨‍👩‍👧", "{", '"q"', "}"];
const fragment = fc.constantFrom(...FRAGMENTS);
const slot = fc.integer({ min: 0, max: 2 });

type Op =
  | { kind: "text" | "args" | "reasoning" | "activity"; slot: number; text: string }
  | { kind: "state"; slot: number }
  | { kind: "close"; slot: number }
  | { kind: "stateSnapshot" | "custom" };

const op: fc.Arbitrary<Op> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constantFrom("text", "args", "reasoning", "activity"), slot, text: fragment }), weight: 10 },
  { arbitrary: fc.record({ kind: fc.constant("state"), slot }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constant("close"), slot }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constantFrom("stateSnapshot", "custom") }), weight: 1 },
);

/**
 * Plays ops as a stream the reducer accepts: each slot's text message, tool call, reasoning
 * message and activity opens on first use; "close" ends the slot's text message and tool call.
 * State patches only add keys, so every patch applies (a failing one is tested below).
 */
function play(ops: readonly Op[]): Frame[] {
  const frames: Frame[] = [];
  const started = new Set<string>();
  const closed = new Set<number>();
  const once = (key: string, frame: Frame) => {
    if (started.has(key)) return;
    started.add(key);
    frames.push(frame);
  };
  for (const next of ops) {
    switch (next.kind) {
      case "text":
        if (closed.has(next.slot)) break;
        once(`m${next.slot}`, { type: "TEXT_MESSAGE_START", messageId: `m${next.slot}`, role: "assistant" });
        frames.push({ type: "TEXT_MESSAGE_CONTENT", messageId: `m${next.slot}`, delta: next.text });
        break;
      case "args":
        if (closed.has(next.slot)) break;
        once(`t${next.slot}`, {
          type: "TOOL_CALL_START",
          toolCallId: `t${next.slot}`,
          toolCallName: "lookup",
          parentMessageId: `m${next.slot}`,
        });
        frames.push({ type: "TOOL_CALL_ARGS", toolCallId: `t${next.slot}`, delta: next.text });
        break;
      case "reasoning":
        once(`r${next.slot}`, { type: "REASONING_MESSAGE_START", messageId: `r${next.slot}`, role: "reasoning" });
        frames.push({ type: "REASONING_MESSAGE_CONTENT", messageId: `r${next.slot}`, delta: next.text });
        break;
      case "activity":
        once(`a${next.slot}`, {
          type: "ACTIVITY_SNAPSHOT",
          messageId: `a${next.slot}`,
          activityType: "plan",
          content: { steps: [] },
        });
        frames.push({
          type: "ACTIVITY_DELTA",
          messageId: `a${next.slot}`,
          activityType: "plan",
          patch: [{ op: "add", path: "/steps/-", value: next.text }],
        });
        break;
      case "state":
        frames.push({ type: "STATE_DELTA", delta: [{ op: "add", path: `/k${next.slot}`, value: frames.length }] });
        break;
      case "close":
        if (closed.has(next.slot)) break;
        closed.add(next.slot);
        if (started.has(`m${next.slot}`)) frames.push({ type: "TEXT_MESSAGE_END", messageId: `m${next.slot}` });
        if (started.has(`t${next.slot}`)) frames.push({ type: "TOOL_CALL_END", toolCallId: `t${next.slot}` });
        break;
      case "stateSnapshot":
        frames.push({ type: "STATE_SNAPSHOT", snapshot: { reset: frames.length } });
        break;
      case "custom":
        frames.push({ type: "CUSTOM", name: "progress", value: frames.length });
        break;
    }
  }
  return frames;
}

const streamWithCuts = fc
  .array(op, { minLength: 20, maxLength: 120, size: "max" })
  .map(play)
  .chain((frames) =>
    fc.tuple(
      fc.constant(frames),
      fc.uniqueArray(fc.integer({ min: 1, max: Math.max(1, frames.length - 1) }), { maxLength: 8, size: "max" }),
    ),
  );

function coalescedBatches(frames: readonly Frame[], cuts: readonly number[]): Frame[] {
  const points = [0, ...[...cuts].sort((a, b) => a - b), frames.length];
  return points.slice(1).flatMap((end, index) => coalesceDeltas(frames.slice(points[index], end)));
}

describe("coalesceDeltas against the @ag-ui/client reducer", () => {
  test("folding coalesced batches equals folding the frames sent: messages and state", async () => {
    await fc.assert(
      fc.asyncProperty(streamWithCuts, async ([frames, cuts]) => {
        const stored = coalescedBatches(frames, cuts);
        expect(stored.length).toBeLessThanOrEqual(frames.length);
        expect(await fold(stored)).toEqual(await fold(frames));
      }),
      { numRuns: 300 },
    );
  });

  test("a sample stream really coalesces and folds to the joined text", async () => {
    const frames = play([
      { kind: "text", slot: 0, text: "Xin " },
      { kind: "reasoning", slot: 0, text: "日本語" },
      { kind: "text", slot: 0, text: "chào" },
      { kind: "state", slot: 0 },
      { kind: "reasoning", slot: 0, text: "😀" },
      { kind: "state", slot: 1 },
      { kind: "close", slot: 0 },
    ]);
    const stored = coalesceDeltas(frames);
    expect(stored.map((frame) => frame.type)).toEqual([
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "REASONING_MESSAGE_START",
      "REASONING_MESSAGE_CONTENT",
      "STATE_DELTA",
      "STATE_DELTA",
      "TEXT_MESSAGE_END",
    ]);
    const folded = await fold(stored);
    expect(folded).toEqual(await fold(frames));
    expect(folded.messages.find((message) => message.id === "m0")).toMatchObject({ content: "Xin chào" });
    expect(folded.state).toEqual({ k0: 5, k1: 7 });
  });

  test("a later STATE_DELTA whose patch fails: folding the stored batches equals folding the frames sent", async () => {
    // The reducer applies each STATE_DELTA all or nothing and skips one that fails
    // (apply/default.ts:693-725): the stored rows must keep each patch on its own.
    const frames: Frame[] = [
      { type: "STATE_DELTA", delta: [{ op: "add", path: "/a", value: 1 }] },
      { type: "STATE_DELTA", delta: [{ op: "add", path: "/b", value: "日本" }] },
      { type: "STATE_DELTA", delta: [{ op: "add", path: "/c", value: 3 }, { op: "replace", path: "/missing/x", value: 2 }] },
      { type: "STATE_DELTA", delta: [{ op: "replace", path: "/a", value: 4 }] },
    ];
    const warn = console.warn;
    console.warn = () => {};
    try {
      for (const cuts of [[], [1], [2], [1, 3]]) {
        const stored = coalescedBatches(frames, cuts);
        expect(stored).toEqual(frames);
        expect((await fold(stored)).state).toEqual({ a: 4, b: "日本" });
      }
      expect((await fold(frames)).state).toEqual({ a: 4, b: "日本" });
    } finally {
      console.warn = warn;
    }
  });

  test("an A2UI surface (ACTIVITY_SNAPSHOT replace, then deltas) is stored and replayed unchanged", async () => {
    // A2UI surfaces arrive as activity messages of activityType "a2ui-surface" (replace: true).
    const surface = (components: unknown[]) => ({ surfaceId: "s1", root: "root", components });
    const frames: Frame[] = [
      { type: "TEXT_MESSAGE_START", messageId: "m0", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m0", delta: "Đây là " },
      {
        type: "ACTIVITY_SNAPSHOT",
        messageId: "ui1",
        activityType: "a2ui-surface",
        replace: true,
        content: surface([{ id: "root", component: { Text: { text: { literalString: "Đang tải…" } } } }]),
      },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m0", delta: "biểu mẫu" },
      {
        type: "ACTIVITY_DELTA",
        messageId: "ui1",
        activityType: "a2ui-surface",
        patch: [{ op: "add", path: "/components/-", value: { id: "name", component: { TextField: { label: "Tên" } } } }],
      },
      {
        type: "ACTIVITY_DELTA",
        messageId: "ui1",
        activityType: "a2ui-surface",
        patch: [{ op: "replace", path: "/components/9/id", value: "fails" }],
      },
      {
        type: "ACTIVITY_DELTA",
        messageId: "ui1",
        activityType: "a2ui-surface",
        patch: [{ op: "replace", path: "/components/0/component/Text/text/literalString", value: "Điền tên 😀" }],
      },
      {
        type: "ACTIVITY_SNAPSHOT",
        messageId: "ui1",
        activityType: "a2ui-surface",
        replace: true,
        content: surface([{ id: "root", component: { Text: { text: { literalString: "Xong" } } } }]),
      },
      { type: "TEXT_MESSAGE_END", messageId: "m0" },
    ];
    const warn = console.warn;
    console.warn = () => {};
    try {
      const sent = await fold(frames);
      for (const cuts of [[], [3], [4, 6], [1, 5, 7]]) {
        const stored = coalescedBatches(frames, cuts);
        expect(stored.filter((frame) => frame.type.startsWith("ACTIVITY_"))).toEqual(
          frames.filter((frame) => frame.type.startsWith("ACTIVITY_")),
        );
        expect(await fold(stored)).toEqual(sent);
      }
      expect(sent.messages.find((message) => message.id === "ui1")).toMatchObject({
        role: "activity",
        activityType: "a2ui-surface",
        content: surface([{ id: "root", component: { Text: { text: { literalString: "Xong" } } } }]),
      });
    } finally {
      console.warn = warn;
    }
  });
});
