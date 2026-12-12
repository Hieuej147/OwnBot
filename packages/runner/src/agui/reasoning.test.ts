import type { BaseEvent } from "@ag-ui/core";
import { expect, test } from "vitest";
import { createIngress, IngressError } from "./ingress.ts";
import { createAgUiMapper } from "./mapper.ts";
import { captureLogs } from "../logging/memory-sink.ts";
import { logEvent } from "../logging/logger.ts";

const ids = { threadId: "t", runId: "r" };
const start = { type: "RUN_STARTED", ...ids };
const end = { type: "RUN_FINISHED", ...ids };
const block = (messageId: string, delta: string, subagentRunId?: string) => [
  { type: "REASONING_START", messageId, subagentRunId },
  { type: "REASONING_MESSAGE_START", messageId, role: "reasoning", subagentRunId },
  { type: "REASONING_MESSAGE_CONTENT", messageId, delta, subagentRunId },
  { type: "REASONING_MESSAGE_END", messageId, subagentRunId },
  { type: "REASONING_END", messageId, subagentRunId },
];

test.each([-1, Number.MAX_VALUE])("remote drops upstream time and metadata (%s)", (timestamp) => {
  const ingress = createIngress(ids);
  ingress.accept(JSON.stringify(start));
  const frames = block("q", "thought").flatMap((frame) => ingress.accept(JSON.stringify({ ...frame, timestamp, rawEvent: { secret: "secret" }, metadata: { other: "secret", ownbot: { truncated: true, kind: "text" } } })));
  expect(frames.every((f) => f.timestamp! > 0 && f.timestamp! < Number.MAX_SAFE_INTEGER)).toBe(true);
  expect(frames.filter((f) => f.type !== "REASONING_MESSAGE_END").every((f) => !("metadata" in f))).toBe(true);
  expect(frames.find((f) => f.type === "REASONING_MESSAGE_END")).toMatchObject({ metadata: { ownbot: { truncated: false } } });
  expect(JSON.stringify(frames)).not.toContain("secret");
  expect(JSON.stringify(frames)).not.toContain('"kind"');
});

test("remote rejects reasoning message reuse as out_of_order", () => {
  const ingress = createIngress(ids);
  [start, ...block("q", "one")].forEach((frame) => ingress.accept(JSON.stringify(frame)));
  expect(() => block("q", "two").forEach((frame) => ingress.accept(JSON.stringify(frame)))).toThrow(new IngressError("out_of_order"));
});

test("mapper closes an earlier block before a provider reuses its open id", () => {
  const mapper = createAgUiMapper();
  const first = mapper.map({ type: "reasoning", payload: { phase: "start", id: "provider-0" } });
  const second = mapper.map({ type: "reasoning", payload: { phase: "start", id: "provider-0" } });
  expect(second.map((f) => f.type)).toEqual(["REASONING_MESSAGE_END", "REASONING_END", "REASONING_START", "REASONING_MESSAGE_START"]);
  expect(second[0]?.messageId).toBe(first[0]?.messageId);
  expect(second[2]?.messageId).not.toBe(first[0]?.messageId);
});

test("mapper ends an open block when the provider starts another one", () => {
  const mapper = createAgUiMapper();
  const first = mapper.map({ type: "reasoning", payload: { phase: "start", id: "provider-0" } });
  const second = mapper.map({ type: "reasoning", payload: { phase: "start", id: "provider-1" } });
  expect(second.map((f) => f.type)).toEqual(["REASONING_MESSAGE_END", "REASONING_END", "REASONING_START", "REASONING_MESSAGE_START"]);
  expect(second[0]).toMatchObject({ messageId: first[0]?.messageId, metadata: { ownbot: { truncated: false } } });
  expect(second[0]?.metadata).toEqual({ ownbot: { truncated: false } });
  expect(mapper.map({ type: "reasoning", payload: { phase: "delta", id: "provider-0", delta: "late" } })).toEqual([]);
});

test("remote text interrupted by reasoning continues in a new server-minted message", () => {
  const ingress = createIngress(ids);
  const text = (type: string, delta?: string) => ({ type, messageId: "a", ...(type === "TEXT_MESSAGE_START" ? { role: "assistant" } : {}), ...(delta === undefined ? {} : { delta }) });
  const frames = [start, text("TEXT_MESSAGE_START"), text("TEXT_MESSAGE_CONTENT", "one"), ...block("r1", "thought"),
    text("TEXT_MESSAGE_CONTENT", "two"), text("TEXT_MESSAGE_END"), ...block("r2", "again"),
    text("TEXT_MESSAGE_START"), text("TEXT_MESSAGE_CONTENT", "three"), text("TEXT_MESSAGE_END"), end,
  ].flatMap((f) => ingress.accept(JSON.stringify(f))) as Array<BaseEvent & { messageId?: string; delta?: string }>;
  const lanes = frames.filter((f) => f.type.startsWith("TEXT_") || f.type === "REASONING_MESSAGE_START").map((f) => [f.type, f.messageId, f.delta]);
  const [, , , , second, , , , third] = lanes.map((lane) => lane[1]);
  expect(lanes).toEqual([
    ["TEXT_MESSAGE_START", "a", undefined], ["TEXT_MESSAGE_CONTENT", "a", "one"], ["TEXT_MESSAGE_END", "a", undefined],
    ["REASONING_MESSAGE_START", "r1", undefined],
    ["TEXT_MESSAGE_START", second, undefined], ["TEXT_MESSAGE_CONTENT", second, "two"], ["TEXT_MESSAGE_END", second, undefined],
    ["REASONING_MESSAGE_START", "r2", undefined],
    ["TEXT_MESSAGE_START", third, undefined], ["TEXT_MESSAGE_CONTENT", third, "three"], ["TEXT_MESSAGE_END", third, undefined],
  ]);
  expect(new Set(["a", second, third]).size).toBe(3);
});

test("remote preserves reasoning tool reasoning text order and caps content", () => {
  const ingress = createIngress(ids);
  const frames = [start, ...block("r1", "é".repeat((16 * 1024))),
    { type: "TOOL_CALL_START", toolCallId: "c", toolCallName: "time" }, { type: "TOOL_CALL_END", toolCallId: "c" },
    ...block("r2", "second"), { type: "TEXT_MESSAGE_START", messageId: "a", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "a", delta: "answer" }, { type: "TEXT_MESSAGE_END", messageId: "a" }, end,
  ].flatMap((f) => ingress.accept(JSON.stringify(f))) as Array<BaseEvent & { delta?: string; metadata?: unknown }>;
  expect(frames.filter((f) => ["REASONING_MESSAGE_CONTENT", "TOOL_CALL_START", "TEXT_MESSAGE_CONTENT"].includes(f.type)).map((f) => f.type)).toEqual(["REASONING_MESSAGE_CONTENT", "TOOL_CALL_START", "REASONING_MESSAGE_CONTENT", "TEXT_MESSAGE_CONTENT"]);
  expect(Buffer.byteLength(frames.find((f) => f.type === "REASONING_MESSAGE_CONTENT")!.delta!)).toBe((16 * 1024));
  expect(frames.find((f) => f.type === "REASONING_MESSAGE_END")).toMatchObject({ metadata: { ownbot: { truncated: true } } });
  expect(frames.filter((f) => f.type.startsWith("REASONING")).every((f) => typeof f.timestamp === "number")).toBe(true);
});

test("remote reasoning chunks continue without ids and preserve subagent scope", () => {
  const ingress = createIngress(ids);
  const frames = [start,
    { type: "SUBAGENT_STARTED", subagentRunId: "s", name: "worker" },
    { type: "REASONING_MESSAGE_CHUNK", messageId: "q", delta: "one", subagentRunId: "s" },
    { type: "REASONING_MESSAGE_CHUNK", delta: "two", subagentRunId: "s" },
    { type: "SUBAGENT_FINISHED", subagentRunId: "s" }, end,
  ].flatMap((frame) => ingress.accept(JSON.stringify(frame)));
  const reasoning = frames.filter((f) => f.type.startsWith("REASONING")) as Array<BaseEvent & { subagentRunId: string; delta?: string }>;
  expect(reasoning.map((f) => f.type)).toEqual(["REASONING_START", "REASONING_MESSAGE_START", "REASONING_MESSAGE_CONTENT", "REASONING_MESSAGE_CONTENT", "REASONING_MESSAGE_END", "REASONING_END"]);
  expect(reasoning.every((f) => f.subagentRunId === "s")).toBe(true);
  expect(reasoning.map((f) => f.delta ?? "").join("")).toBe("onetwo");
});

test.each([
  [{ type: "REASONING_MESSAGE_CONTENT", messageId: "q", delta: "private" }],
  [{ type: "REASONING_MESSAGE_END", messageId: "q" }],
  [{ type: "REASONING_END", messageId: "q" }],
  [block("q", "x")[0], block("q", "x")[1], { type: "REASONING_END", messageId: "q" }],
  [block("q", "x")[0], block("q", "x")[1], { type: "REASONING_MESSAGE_CONTENT", messageId: "q", delta: "x", subagentRunId: "other" }],
])("remote rejects malformed reasoning sequence %#", (...frames) => {
  const ingress = createIngress(ids);
  ingress.accept(JSON.stringify(start));
  expect(() => frames.forEach((f) => ingress.accept(JSON.stringify(f)))).toThrow(new IngressError("out_of_order"));
});

test("log sinks redact reasoning and event deltas at every depth", () => {
  const logs = captureLogs();
  try {
    const entry = { event: "run.frame_refused" as const, threadId: "t", runId: "r", reason: "test", type: "REASONING_MESSAGE_CONTENT", reasoning: "PRIVATE-REASONING", nested: { type: "REASONING_MESSAGE_CONTENT", reasoning_details: "PRIVATE-REASONING", delta: "PRIVATE-REASONING", text: "PRIVATE-REASONING" }, bytes: 17 };
    logEvent(entry);
    logEvent({ event: "run.frame_refused" as const, threadId: "t", runId: "r", reason: "test", type: "reasoning", payload: { phase: "delta", id: "p", delta: "PRIVATE-REASONING" }, nested: { type: "reasoning", payload: { delta: "PRIVATE-REASONING" } } } as never);
    expect(logs.output()).not.toContain("PRIVATE-REASONING");
    expect(logs.output()).toContain("17");
  } finally { logs.restore(); }
});
