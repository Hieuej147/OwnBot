import * as fc from "fast-check";
import { describe, expect, test } from "vitest";
import { type Frame, classifyFrame, coalesceDeltas } from "./coalesce.ts";
import { type StoredEvent, projectMessages } from "./project.ts";

const R = "22222222-2222-4222-8222-222222222222";
const AT = new Date(Date.UTC(2026, 9, 17, 10, 0, 0));

/** Frames as log rows of one run, seq from 1. */
const rows = (frames: readonly Frame[]): StoredEvent[] =>
  frames.map((frame, index) => ({ seq: index + 1, type: frame.type, payload: frame, runId: R, createdAt: AT }));

const content = (messageId: string, delta: string, extra: Record<string, unknown> = {}): Frame => ({
  type: "TEXT_MESSAGE_CONTENT",
  messageId,
  delta,
  ...extra,
});

describe("classifyFrame", () => {
  test.each([
    ["RUN_STARTED", "boundary"],
    ["RUN_FINISHED", "boundary"],
    ["RUN_ERROR", "boundary"],
    ["TEXT_MESSAGE_START", "boundary"],
    ["TOOL_CALL_START", "boundary"],
    ["TOOL_CALL_END", "boundary"],
    ["TOOL_CALL_RESULT", "boundary"],
    ["MESSAGES_SNAPSHOT", "boundary"],
    ["SUBAGENT_STARTED", "boundary"],
    ["SUBAGENT_FINISHED", "boundary"],
    ["SUBAGENT_ERROR", "boundary"],
    ["TEXT_MESSAGE_CONTENT", "delta"],
    ["TOOL_CALL_ARGS", "delta"],
    ["REASONING_MESSAGE_CONTENT", "delta"],
    ["TEXT_MESSAGE_END", "other"],
    ["REASONING_START", "boundary"],
    ["REASONING_END", "boundary"],
    ["REASONING_MESSAGE_START", "boundary"],
    ["REASONING_MESSAGE_END", "boundary"],
    ["REASONING_ENCRYPTED_VALUE", "other"],
    ["STATE_SNAPSHOT", "other"],
    ["STATE_DELTA", "other"],
    ["ACTIVITY_DELTA", "other"],
    ["ACTIVITY_SNAPSHOT", "other"],
    ["CUSTOM", "other"],
    ["STEP_STARTED", "other"],
    ["STEP_FINISHED", "other"],
    ["TEXT_MESSAGE_CHUNK", "other"],
    ["RAW", "other"],
  ])("%s is %s", (type, kind) => {
    expect(classifyFrame(type)).toBe(kind);
  });

  test("TOOL_CALL_START into an existing assistant message is other", () => {
    expect(classifyFrame("TOOL_CALL_START", { opensMessage: false })).toBe("other");
    expect(classifyFrame("TOOL_CALL_START", { opensMessage: true })).toBe("boundary");
  });
});

describe("coalesceDeltas", () => {
  test("text deltas of one message become one frame with the first timestamp", () => {
    expect(
      coalesceDeltas([content("a1", "Xin ", { timestamp: 1 }), content("a1", "chào", { timestamp: 2 }), content("a1", " 😀", { timestamp: 3 })]),
    ).toEqual([content("a1", "Xin chào 😀", { timestamp: 1 })]);
  });

  test("each key coalesces on its own; state and activity patches are never merged", () => {
    const frames: Frame[] = [
      { type: "TOOL_CALL_ARGS", toolCallId: "t1", delta: '{"q":' },
      { type: "REASONING_MESSAGE_CONTENT", messageId: "r1", delta: "think" },
      { type: "TOOL_CALL_ARGS", toolCallId: "t1", delta: '"日本"}' },
      { type: "REASONING_MESSAGE_CONTENT", messageId: "r1", delta: "ing" },
      { type: "STATE_DELTA", delta: [{ op: "add", path: "/a", value: 1 }] },
      { type: "ACTIVITY_DELTA", messageId: "act", activityType: "plan", patch: [{ op: "add", path: "/x", value: 1 }] },
      { type: "STATE_DELTA", delta: [{ op: "replace", path: "/a", value: 2 }] },
      { type: "ACTIVITY_DELTA", messageId: "act", activityType: "plan", patch: [{ op: "remove", path: "/x" }] },
    ];
    expect(coalesceDeltas(frames)).toEqual([
      { type: "TOOL_CALL_ARGS", toolCallId: "t1", delta: '{"q":"日本"}' },
      { type: "REASONING_MESSAGE_CONTENT", messageId: "r1", delta: "thinking" },
      ...frames.slice(4),
    ]);
  });

  test("a delta moves up only past frames that do not touch its key; other frames keep their order", () => {
    const frames: Frame[] = [
      content("a1", "a"),
      { type: "CUSTOM", name: "n", value: 1 },
      { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" },
      content("a2", "x"),
      content("a1", "b"),
      { type: "TEXT_MESSAGE_END", messageId: "a2" },
      content("a1", "c"),
    ];
    expect(coalesceDeltas(frames)).toEqual([
      content("a1", "abc"),
      { type: "CUSTOM", name: "n", value: 1 },
      { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" },
      content("a2", "x"),
      { type: "TEXT_MESSAGE_END", messageId: "a2" },
    ]);
  });

  test.each<[string, Frame]>([
    ["its own END", { type: "TEXT_MESSAGE_END", messageId: "a1" }],
    ["a tool call into the message", { type: "TOOL_CALL_START", toolCallId: "t1", toolCallName: "f", parentMessageId: "a1" }],
    ["MESSAGES_SNAPSHOT", { type: "MESSAGES_SNAPSHOT", messages: [] }],
    ["RUN_ERROR", { type: "RUN_ERROR", message: "x" }],
    ["a chunk without id", { type: "TEXT_MESSAGE_CHUNK", delta: "z" }],
    ["an unknown type", { type: "SOMETHING_NEW" }],
    ["a delta of the same message from a subagent", content("a1", "s", { subagentRunId: "s1" })],
    ["a delta with metadata", content("a1", "m", { metadata: { k: 1 } })],
  ])("never folds across %s", (_name, between) => {
    const frames = [content("a1", "a"), between, content("a1", "b")];
    expect(coalesceDeltas(frames)).toEqual(frames);
  });

  test("state frames are kept as they are and do not stop text", () => {
    const frames: Frame[] = [
      { type: "STATE_DELTA", delta: [{ op: "add", path: "/a", value: 1 }] },
      content("a1", "x"),
      { type: "STATE_SNAPSHOT", snapshot: { b: 1 } },
      { type: "STATE_DELTA", delta: [{ op: "add", path: "/c", value: 1 }] },
      content("a1", "y"),
    ];
    expect(coalesceDeltas(frames)).toEqual([frames[0], content("a1", "xy"), frames[2], frames[3]]);
  });

  test("frames with metadata, different fields or a malformed delta are kept as is", () => {
    const frames: Frame[] = [
      content("a1", "a", { metadata: { k: 1 } }),
      content("a1", "b", { metadata: { k: 1 } }),
      content("a2", "a", { rawEvent: { n: 1 } }),
      content("a2", "b", { rawEvent: { n: 2 } }),
      content("a3", "a"),
      content("a3", "b", { subagentRunId: "s1" }),
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a4", delta: 1 },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a4", delta: 2 },
      { type: "STATE_DELTA", delta: "not a patch" },
      { type: "STATE_DELTA", delta: "not a patch" },
    ];
    expect(coalesceDeltas(frames)).toEqual(frames);
  });

  test("does not modify its input", () => {
    const frames = [content("a1", "a"), content("a1", "b")];
    const copy = structuredClone(frames);
    coalesceDeltas(frames);
    expect(frames).toEqual(copy);
  });

  test("Vietnamese combining marks and surrogate pairs cut between deltas rejoin", () => {
    // "ệ" as e + U+0323 + U+0302, and 😀 as its two UTF-16 halves.
    const deltas = ["Vi", "e", "̣", "̂t ", "\uD83D", "\uDE00"];
    const [merged] = coalesceDeltas(deltas.map((delta) => content("a1", delta)));
    expect(merged).toEqual(content("a1", "Việt 😀"));
    expect((merged!.delta as string).normalize("NFC")).toBe("Việt 😀");
  });
});

/** Text fragments: several scripts, emoji, a combining mark and lone UTF-16 halves of 😀. */
const FRAGMENTS = ["Xin ", "chào", "e", "́", "日本語", "مرحبا", "😀", "\uD83D", "\uDE00", "👨‍👩‍👧", "a", " "];
const fragment = fc.constantFrom(...FRAGMENTS);
const slot = fc.integer({ min: 0, max: 2 });
const subagent = fc.option(fc.constantFrom("s1", "s2"), { nil: undefined });

type Op =
  | { kind: "start" | "end" | "reasoningStart" | "reasoningEnd"; slot: number }
  | { kind: "content"; slot: number; text: string; subagentRunId?: string; metadata: boolean }
  | { kind: "reasoning"; slot: number; text: string }
  | { kind: "toolStart"; slot: number; parent: number | null }
  | { kind: "toolArgs"; slot: number; text: string; subagentRunId?: string }
  | { kind: "toolEnd" | "toolResult"; slot: number }
  | { kind: "state"; slot: number }
  | { kind: "stateSnapshot" | "custom" | "messagesSnapshot" }
  | { kind: "chunk"; slot: number | null; text: string };

const op: fc.Arbitrary<Op> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constantFrom("start", "reasoningStart"), slot }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constantFrom("end", "reasoningEnd"), slot }), weight: 1 },
  {
    arbitrary: fc.record({ kind: fc.constant("content"), slot, text: fragment, subagentRunId: subagent, metadata: fc.boolean() }, { requiredKeys: ["kind", "slot", "text", "metadata"] }),
    weight: 8,
  },
  { arbitrary: fc.record({ kind: fc.constant("reasoning"), slot, text: fragment }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constant("toolStart"), slot, parent: fc.option(slot, { nil: null }) }), weight: 2 },
  {
    arbitrary: fc.record({ kind: fc.constant("toolArgs"), slot, text: fragment, subagentRunId: subagent }, { requiredKeys: ["kind", "slot", "text"] }),
    weight: 4,
  },
  { arbitrary: fc.record({ kind: fc.constantFrom("toolEnd", "toolResult"), slot }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constant("state"), slot }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constantFrom("stateSnapshot", "custom", "messagesSnapshot") }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("chunk"), slot: fc.option(slot, { nil: null }), text: fragment }), weight: 1 },
);

/**
 * Plays ops as a valid stream: content only inside its message's START/END, args only for a
 * started and not ended call, a result once per ended call. Ops that would break that are skipped.
 */
function play(ops: readonly Op[]): Frame[] {
  const frames: Frame[] = [];
  const opened = new Set<number>();
  const closed = new Set<number>();
  const reasoning = new Set<number>();
  const calls = new Map<number, "open" | "ended" | "done">();
  let snapshots = 0;
  for (const next of ops) {
    const message = `m${"slot" in next ? next.slot : 0}`;
    switch (next.kind) {
      case "start":
        if (opened.has(next.slot)) break;
        opened.add(next.slot);
        frames.push({ type: "TEXT_MESSAGE_START", messageId: message, role: "assistant" });
        break;
      case "end":
        if (!opened.has(next.slot) || closed.has(next.slot)) break;
        closed.add(next.slot);
        frames.push({ type: "TEXT_MESSAGE_END", messageId: message });
        break;
      case "content":
        if (!opened.has(next.slot) || closed.has(next.slot)) break;
        frames.push(
          content(message, next.text, {
            ...(next.subagentRunId !== undefined ? { subagentRunId: next.subagentRunId } : {}),
            ...(next.metadata ? { metadata: { n: frames.length } } : {}),
          }),
        );
        break;
      case "reasoningStart":
        if (reasoning.has(next.slot)) break;
        reasoning.add(next.slot);
        frames.push({ type: "REASONING_MESSAGE_START", messageId: `r${next.slot}`, role: "reasoning" });
        break;
      case "reasoningEnd":
        if (!reasoning.has(next.slot)) break;
        frames.push({ type: "REASONING_MESSAGE_END", messageId: `r${next.slot}` });
        break;
      case "reasoning":
        if (!reasoning.has(next.slot)) break;
        frames.push({ type: "REASONING_MESSAGE_CONTENT", messageId: `r${next.slot}`, delta: next.text });
        break;
      case "toolStart":
        if (calls.has(next.slot)) break;
        calls.set(next.slot, "open");
        frames.push({
          type: "TOOL_CALL_START",
          toolCallId: `t${next.slot}`,
          toolCallName: "lookup",
          ...(next.parent !== null ? { parentMessageId: `m${next.parent}` } : {}),
        });
        break;
      case "toolArgs":
        if (calls.get(next.slot) !== "open") break;
        frames.push({
          type: "TOOL_CALL_ARGS",
          toolCallId: `t${next.slot}`,
          delta: next.text,
          ...(next.subagentRunId !== undefined ? { subagentRunId: next.subagentRunId } : {}),
        });
        break;
      case "toolEnd":
        if (calls.get(next.slot) !== "open") break;
        calls.set(next.slot, "ended");
        frames.push({ type: "TOOL_CALL_END", toolCallId: `t${next.slot}` });
        break;
      case "toolResult":
        if (calls.get(next.slot) !== "ended") break;
        calls.set(next.slot, "done");
        frames.push({ type: "TOOL_CALL_RESULT", messageId: `tr${next.slot}`, toolCallId: `t${next.slot}`, content: "ok", role: "tool" });
        break;
      case "state":
        frames.push({ type: "STATE_DELTA", delta: [{ op: "add", path: `/k${next.slot}`, value: frames.length }] });
        break;
      case "stateSnapshot":
        frames.push({ type: "STATE_SNAPSHOT", snapshot: { reset: frames.length } });
        break;
      case "custom":
        frames.push({ type: "CUSTOM", name: "progress", value: frames.length });
        break;
      case "messagesSnapshot":
        snapshots += 1;
        frames.push({
          type: "MESSAGES_SNAPSHOT",
          messages: [{ id: "m0", role: "assistant", content: `snapshot ${snapshots}` }],
        });
        break;
      case "chunk":
        frames.push({
          type: "TEXT_MESSAGE_CHUNK",
          ...(next.slot !== null ? { messageId: `c${next.slot}` } : {}),
          delta: next.text,
        });
        break;
    }
  }
  return frames;
}

/** A stream and cut points splitting it into batches, as checkpoints would. */
const streamWithCuts = fc
  .array(op, { minLength: 20, maxLength: 150, size: "max" })
  .map(play)
  .chain((frames) =>
    fc.tuple(
      fc.constant(frames),
      fc.uniqueArray(fc.integer({ min: 1, max: Math.max(1, frames.length - 1) }), { maxLength: 8, size: "max" }),
    ),
  );

function batches(frames: readonly Frame[], cuts: readonly number[]): Frame[][] {
  const points = [0, ...[...cuts].sort((a, b) => a - b).filter((cut) => cut < frames.length), frames.length];
  return points.slice(1).map((end, index) => frames.slice(points[index], end));
}

describe("coalesceDeltas properties", () => {
  const RUNS = 1_000;

  test("the generated streams coalesce", () => {
    const samples = fc.sample(streamWithCuts, { numRuns: 200, seed: 1 });
    const shorter = samples.filter(([frames]) => coalesceDeltas(frames).length < frames.length);
    expect(shorter.length).toBeGreaterThan(120);
  });

  test("the log of coalesced batches projects to the same messages as the frames sent", () => {
    fc.assert(
      fc.property(streamWithCuts, ([frames, cuts]) => {
        const stored = batches(frames, cuts).flatMap(coalesceDeltas);
        expect(projectMessages(rows(stored))).toEqual(projectMessages(rows(frames)));
      }),
      { numRuns: RUNS },
    );
  });

  test("idempotent, and coalescing batches then the whole equals coalescing the whole", () => {
    fc.assert(
      fc.property(streamWithCuts, ([frames, cuts]) => {
        const whole = coalesceDeltas(frames);
        expect(coalesceDeltas(whole)).toEqual(whole);
        expect(coalesceDeltas(batches(frames, cuts).flatMap(coalesceDeltas))).toEqual(whole);
      }),
      { numRuns: RUNS },
    );
  });

  test("never more frames, and the frames that are not deltas keep their order", () => {
    const isDelta = (frame: Frame) => classifyFrame(frame.type) === "delta";
    fc.assert(
      fc.property(streamWithCuts, ([frames]) => {
        const coalesced = coalesceDeltas(frames);
        expect(coalesced.length).toBeLessThanOrEqual(frames.length);
        expect(coalesced.filter((frame) => !isDelta(frame))).toEqual(frames.filter((frame) => !isDelta(frame)));
      }),
      { numRuns: RUNS },
    );
  });
});
