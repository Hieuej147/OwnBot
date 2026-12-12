import { expect, test, vi } from "vitest";
import { createReasoningGate, ReasoningSequenceError } from "./reasoning.ts";

test.each(["TOOL_CALL_START", "TEXT_MESSAGE_START"])("keeps an explicit span across %s after a chunk", (type) => {
  const gate = createReasoningGate();
  gate({ type: "REASONING_START", messageId: "span" });
  gate({ type: "REASONING_MESSAGE_CHUNK", messageId: "m", delta: "thought" });
  expect(gate({ type })).toEqual([{ type }]);
  expect(gate({ type: "REASONING_END", messageId: "span" }).map((f) => f.type)).toEqual(["REASONING_MESSAGE_END", "REASONING_END"]);
});

test("empty chunk closes its message while its explicit span remains open", () => {
  const gate = createReasoningGate();
  gate({ type: "REASONING_START", messageId: "span" });
  gate({ type: "REASONING_MESSAGE_CHUNK", messageId: "m", delta: "" });
  expect(gate({ type: "REASONING_END", messageId: "span" }).map((f) => f.type)).toEqual(["REASONING_END"]);
});

test("rejects reuse of a closed reasoning message id", () => {
  const gate = createReasoningGate();
  gate({ type: "REASONING_MESSAGE_CHUNK", messageId: "m", delta: "" });
  expect(() => gate({ type: "REASONING_MESSAGE_CHUNK", messageId: "m", delta: "again" })).toThrow(ReasoningSequenceError);
});

test.each([-100, Number.MAX_VALUE])("stamps receive time instead of upstream time %s and ignores upstream metadata", (timestamp) => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1234);
  try {
    const gate = createReasoningGate();
    const frames = gate({ type: "REASONING_MESSAGE_CHUNK", messageId: "m", delta: "", timestamp, metadata: { ownbot: { truncated: true, kind: "text" } } });
    expect(frames.every((f) => f.timestamp === 1234)).toBe(true);
    expect(frames.find((f) => f.type === "REASONING_MESSAGE_END")).toMatchObject({ metadata: { ownbot: { truncated: false } } });
  } finally { clock.mockRestore(); }
});

test("implicit spans end with their message and terminal repair marks interruption", () => {
  const gate = createReasoningGate();
  gate({ type: "REASONING_MESSAGE_CHUNK", messageId: "m", delta: "thought" });
  expect(gate({ type: "REASONING_MESSAGE_END", messageId: "m" }).map((f) => f.type)).toEqual(["REASONING_MESSAGE_END", "REASONING_END"]);
  gate({ type: "REASONING_START", messageId: "s" });
  gate({ type: "REASONING_MESSAGE_START", messageId: "n", role: "reasoning" });
  expect(gate({ type: "RUN_FINISHED" })[0]).toMatchObject({ metadata: { ownbot: { interrupted: true } } });
});

test("implicit duration stops at its last message, before run end", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    const gate = createReasoningGate();
    expect(gate({ type: "REASONING_MESSAGE_CHUNK", messageId: "m", delta: "thought" })[0]).toMatchObject({ timestamp: 1000 });
    clock.mockReturnValue(1400);
    expect(gate({ type: "REASONING_MESSAGE_END", messageId: "m" })).toEqual([
      { type: "REASONING_MESSAGE_END", messageId: "m", timestamp: 1400, metadata: { ownbot: { truncated: false } } },
      { type: "REASONING_END", messageId: "m", timestamp: 1400 },
    ]);
    clock.mockReturnValue(9000);
    expect(gate({ type: "RUN_FINISHED" })).toEqual([{ type: "RUN_FINISHED" }]);
  } finally { clock.mockRestore(); }
});

test("caps UTF-8 reasoning and marks the block without failing", () => {
  const gate = createReasoningGate({ block: 4, run: 5 });
  gate({ type: "REASONING_START", messageId: "r" });
  gate({ type: "REASONING_MESSAGE_START", messageId: "r", role: "reasoning" });
  expect(gate({ type: "REASONING_MESSAGE_CONTENT", messageId: "r", delta: "ééé" })[0]).toMatchObject({ delta: "éé" });
  expect(gate({ type: "REASONING_MESSAGE_END", messageId: "r" })[0]).toMatchObject({ metadata: { ownbot: { truncated: true } } });
});

test("rejects orphan content and orphan ends", () => {
  for (const type of ["REASONING_MESSAGE_CONTENT", "REASONING_MESSAGE_END", "REASONING_END"]) {
    expect(() => createReasoningGate()({ type, messageId: "r", delta: "private" })).toThrow(ReasoningSequenceError);
  }
});

test("expands chunks with timestamps and scope", () => {
  const gate = createReasoningGate();
  const frames = [...gate({ type: "REASONING_MESSAGE_CHUNK", messageId: "r", delta: "private", subagentRunId: "s" }), ...gate({ type: "RUN_FINISHED" })].filter((f) => f.type !== "RUN_FINISHED");
  expect(frames.map((f) => f.type)).toEqual(["REASONING_START", "REASONING_MESSAGE_START", "REASONING_MESSAGE_CONTENT", "REASONING_MESSAGE_END", "REASONING_END"]);
  expect(frames.every((f) => "timestamp" in f && typeof f.timestamp === "number" && "subagentRunId" in f && f.subagentRunId === "s")).toBe(true);
});

test("shares the run budget across concurrent subagents and preserves UTF-8 prefixes", () => {
  const gate = createReasoningGate({ block: 4, run: 5 });
  for (const id of ["a", "b"]) {
    gate({ type: "REASONING_START", messageId: id, subagentRunId: id });
    gate({ type: "REASONING_MESSAGE_START", messageId: id, subagentRunId: id, role: "reasoning" });
  }
  expect(gate({ type: "REASONING_MESSAGE_CONTENT", messageId: "a", subagentRunId: "a", delta: "ééé" })[0]).toMatchObject({ delta: "éé" });
  expect(gate({ type: "REASONING_MESSAGE_CONTENT", messageId: "a", subagentRunId: "a", delta: "x" })).toEqual([]);
  expect(gate({ type: "REASONING_MESSAGE_CONTENT", messageId: "b", subagentRunId: "b", delta: "xy" })[0]).toMatchObject({ delta: "x" });
  const ends = gate({ type: "RUN_FINISHED" }).filter((f) => f.type === "REASONING_MESSAGE_END");
  expect(ends).toHaveLength(2);
  expect(ends.every((f) => "metadata" in f && f.metadata?.ownbot.truncated)).toBe(true);
});

test("chunks inside an explicit span close on its explicit end", () => {
  const gate = createReasoningGate();
  gate({ type: "REASONING_START", messageId: "r" });
  expect(gate({ type: "REASONING_MESSAGE_CHUNK", messageId: "r", delta: "x" }).map((f) => f.type)).toEqual(["REASONING_MESSAGE_START", "REASONING_MESSAGE_CONTENT"]);
  expect(gate({ type: "REASONING_END", messageId: "r" }).map((f) => f.type)).toEqual(["REASONING_MESSAGE_END", "REASONING_END"]);
});

test("accepts standard distinct span and message ids and empty chunk closure", () => {
  const gate = createReasoningGate();
  gate({ type: "REASONING_START", messageId: "span" });
  gate({ type: "REASONING_MESSAGE_START", messageId: "message", role: "reasoning" });
  expect(gate({ type: "REASONING_MESSAGE_CONTENT", messageId: "message", delta: "x" })[0]).toMatchObject({ messageId: "message", delta: "x" });
  gate({ type: "REASONING_MESSAGE_END", messageId: "message" });
  gate({ type: "REASONING_END", messageId: "span" });
  gate({ type: "REASONING_MESSAGE_CHUNK", messageId: "next", delta: "x" });
  expect(gate({ type: "REASONING_MESSAGE_CHUNK", delta: "" }).map((f) => f.type)).toEqual(["REASONING_MESSAGE_END", "REASONING_END"]);
});

test("provider state does not close a reasoning chunk lane", () => {
  const gate = createReasoningGate();
  gate({ type: "REASONING_MESSAGE_CHUNK", messageId: "r", delta: "a" });
  expect(gate({ type: "REASONING_ENCRYPTED_VALUE", subtype: "tool-call", entityId: "c", encryptedValue: "opaque" })).toHaveLength(1);
  expect(gate({ type: "REASONING_MESSAGE_CHUNK", delta: "b" }).map((f) => f.type)).toEqual(["REASONING_MESSAGE_CONTENT"]);
});

test("allows explicit interleaving and rolls back a malformed frame before terminal repair", () => {
  const gate = createReasoningGate();
  gate({ type: "REASONING_MESSAGE_CHUNK", messageId: "r", delta: "x" });
  expect(() => gate({ type: "REASONING_MESSAGE_CONTENT", messageId: "missing", delta: "private" })).toThrow(ReasoningSequenceError);
  expect(gate({ type: "RUN_ERROR" }).map((f) => f.type)).toEqual(["REASONING_MESSAGE_END", "REASONING_END", "RUN_ERROR"]);
  gate({ type: "REASONING_START", messageId: "next" });
  gate({ type: "REASONING_MESSAGE_START", messageId: "next", role: "reasoning" });
  expect(gate({ type: "TOOL_CALL_START", toolCallId: "t" })).toHaveLength(1);
  expect(gate({ type: "REASONING_MESSAGE_CONTENT", messageId: "next", delta: "still open" })).toHaveLength(1);
});

test("rejects a second open reasoning message in the same scope, allows one per subagent", () => {
  const gate = createReasoningGate();
  gate({ type: "REASONING_START", messageId: "a" });
  gate({ type: "REASONING_MESSAGE_START", messageId: "a", role: "reasoning" });
  gate({ type: "REASONING_START", messageId: "b" });
  expect(() => gate({ type: "REASONING_MESSAGE_START", messageId: "b", role: "reasoning" })).toThrow(ReasoningSequenceError);
  expect(() => gate({ type: "REASONING_MESSAGE_CHUNK", messageId: "c", delta: "x" })).toThrow(ReasoningSequenceError);
  expect(gate({ type: "REASONING_MESSAGE_START", messageId: "s", role: "reasoning", subagentRunId: "sub" }).map((f) => f.type))
    .toEqual(["REASONING_START", "REASONING_MESSAGE_START"]);
  gate({ type: "REASONING_MESSAGE_END", messageId: "a" });
  expect(gate({ type: "REASONING_MESSAGE_START", messageId: "b", role: "reasoning" }).map((f) => f.type)).toEqual(["REASONING_MESSAGE_START"]);
});

test("a message start without an enclosing span opens an implicit one that ends with it", () => {
  const gate = createReasoningGate();
  expect(gate({ type: "REASONING_MESSAGE_START", messageId: "m", role: "reasoning" }).map((f) => f.type)).toEqual(["REASONING_START", "REASONING_MESSAGE_START"]);
  gate({ type: "REASONING_MESSAGE_CONTENT", messageId: "m", delta: "x" });
  expect(gate({ type: "REASONING_MESSAGE_END", messageId: "m" }).map((f) => f.type)).toEqual(["REASONING_MESSAGE_END", "REASONING_END"]);
  expect(gate({ type: "RUN_FINISHED" })).toEqual([{ type: "RUN_FINISHED" }]);
});

test("the first message of a span is timed from the span start, a later one from its own start", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  try {
    const gate = createReasoningGate();
    gate({ type: "REASONING_START", messageId: "span" });
    clock.mockReturnValue(250);
    expect(gate({ type: "REASONING_MESSAGE_START", messageId: "one", role: "reasoning" })[0]).toMatchObject({ timestamp: 100 });
    gate({ type: "REASONING_MESSAGE_END", messageId: "one" });
    clock.mockReturnValue(400);
    expect(gate({ type: "REASONING_MESSAGE_START", messageId: "two", role: "reasoning" })[0]).toMatchObject({ timestamp: 400 });
  } finally { clock.mockRestore(); }
});

test.each([
  ["trusted", { truncated: true, interrupted: true, kind: "text" }],
  ["flags", { truncated: true, interrupted: true }],
  ["none", { truncated: false }],
] as const)("metadata trust %s keeps only what that source may claim", (metadata, expected) => {
  const gate = createReasoningGate(undefined, { metadata });
  gate({ type: "REASONING_MESSAGE_START", messageId: "m", role: "reasoning" });
  const end = gate({ type: "REASONING_MESSAGE_END", messageId: "m", metadata: { ownbot: { truncated: true, interrupted: true, kind: "text" } } })[0];
  expect(end).toMatchObject({ metadata: { ownbot: expected } });
  expect((end as { metadata: { ownbot: object } }).metadata.ownbot).toEqual(expected);
});
