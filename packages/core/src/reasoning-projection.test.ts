import { expect, test } from "vitest";
import { projectMessages, type StoredEvent } from "./project.ts";
import { readMessageContent, toAgUiMessage, toMessageContent } from "./message.ts";
import { compareProjection } from "./projection-check.ts";

test("reasoning projection follows opening seq, span ownership, timing and server flags", () => {
  const frames = [
    { type: "REASONING_START", messageId: "span", subagentRunId: "s", timestamp: 1000 },
    { type: "REASONING_MESSAGE_START", messageId: "r", subagentRunId: "s", role: "reasoning", timestamp: 1100 },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "r", subagentRunId: "s", delta: "thought" },
    { type: "TOOL_CALL_START", toolCallId: "c", toolCallName: "lookup" },
    { type: "REASONING_MESSAGE_END", messageId: "r", subagentRunId: "s", timestamp: 1500, metadata: { ownbot: { truncated: true, interrupted: true } } },
    { type: "REASONING_END", messageId: "span", subagentRunId: "s", timestamp: 9000 },
  ];
  const events: StoredEvent[] = frames.map((payload, seq) => ({ type: payload.type, payload, seq, runId: "run", createdAt: new Date(seq) }));
  const projected = projectMessages(events);
  expect(projected.map((m) => m.role)).toEqual(["reasoning", "assistant"]);
  expect(projected[0]).toMatchObject({ text: "thought", subagentRunId: "s", reasoning: { spanId: "span", startedAt: 1100, endedAt: 1500, interrupted: true, truncated: true } });
  const rows = projected.map((message) => ({ ...message, content: toMessageContent(message.role, message) }));
  expect(readMessageContent(rows[0]?.content).subagentRunId).toBe("s");
  // The same subagent shape as every other role.
  expect(rows[0]?.content).toMatchObject({ subagent: { runId: "s" } });
  expect(rows[0]?.content).not.toHaveProperty("subagentRunId");
  expect(compareProjection(events, rows).problems).toEqual([]);
  expect(toAgUiMessage(rows[0]!)).toBeNull();
  rows[0]!.content = { ...rows[0]!.content as object, endedAt: 9999 };
  expect(compareProjection(events, rows).problems).toEqual(["r: reasoning"]);
});

test("a reasoning message without a timestamp or span is still projected, timed by when it was stored", () => {
  const frames = [
    { type: "REASONING_MESSAGE_START", messageId: "r", role: "reasoning" },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "r", delta: "thought" },
    { type: "REASONING_MESSAGE_END", messageId: "r" },
  ];
  const events: StoredEvent[] = frames.map((payload, seq) => ({ type: payload.type, payload, seq, runId: "run", createdAt: new Date(5000 + seq) }));
  const projected = projectMessages(events);
  expect(projected).toHaveLength(1);
  expect(projected[0]).toMatchObject({ role: "reasoning", text: "thought", reasoning: { spanId: "r", startedAt: 5000, endedAt: 5002, interrupted: false } });
});
