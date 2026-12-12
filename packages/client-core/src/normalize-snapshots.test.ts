import { EventType, type BaseEvent } from "@ag-ui/client";
import { describe, expect, test } from "vitest";
import { createSnapshotNormalizer } from "./normalize-snapshots.js";

const event = (type: EventType, fields: Record<string, unknown> = {}) => ({ type, ...fields }) as BaseEvent;
const call = (id: string, name = "task") => ({ id, type: "function", function: { name, arguments: `{"id":"${id}"}` } });

describe("snapshot normalization for react-ag-ui", () => {
  test("keeps earlier history while a snapshot-only call becomes available before approval", () => {
    const normalize = createSnapshotNormalizer([{ id: "old-user" }, { id: "old-assistant", toolCalls: [{ id: "old-call" }] }]);
    const output = [
      event(EventType.RUN_STARTED, { threadId: "thread", runId: "run" }),
      event(EventType.MESSAGES_SNAPSHOT, { messages: [
        { id: "old-assistant", role: "assistant", content: "old", toolCalls: [call("old-call")] },
        { id: "new-assistant", role: "assistant", content: "", toolCalls: [call("new-call", "delete_note")] },
      ] }),
      event(EventType.RUN_FINISHED, { threadId: "thread", runId: "run", outcome: { type: "interrupt", interrupts: [{ id: "approval", reason: "tool_call", toolCallId: "new-call" }] } }),
    ].flatMap(normalize);
    expect(output.map((frame) => frame.type)).toEqual([
      EventType.RUN_STARTED, EventType.TOOL_CALL_START, EventType.TOOL_CALL_ARGS, EventType.TOOL_CALL_END, EventType.RUN_FINISHED,
    ]);
    expect(output[1]).toMatchObject({ toolCallId: "new-call", toolCallName: "delete_note", parentMessageId: "new-assistant" });
    expect(output[2]).toMatchObject({ delta: '{"id":"new-call"}' });
  });

  test("does not duplicate a call or result when the stream and final snapshot repeat them", () => {
    const normalize = createSnapshotNormalizer();
    const output = [
      event(EventType.RUN_STARTED, { threadId: "thread", runId: "run" }),
      event(EventType.MESSAGES_SNAPSHOT, { messages: [{ id: "assistant", role: "assistant", content: "", toolCalls: [call("call")] }] }),
      event(EventType.TOOL_CALL_START, { toolCallId: "call", toolCallName: "task" }),
      event(EventType.TOOL_CALL_ARGS, { toolCallId: "call", delta: "duplicate" }),
      event(EventType.TOOL_CALL_END, { toolCallId: "call" }),
      event(EventType.TOOL_CALL_RESULT, { messageId: "result", toolCallId: "call", content: "done" }),
      event(EventType.MESSAGES_SNAPSHOT, { messages: [
        { id: "assistant", role: "assistant", content: "", toolCalls: [call("call")] },
        { id: "result-copy", role: "tool", toolCallId: "call", content: "done" },
      ] }),
    ].flatMap(normalize);
    expect(output.filter((frame) => frame.type === EventType.TOOL_CALL_START)).toHaveLength(1);
    expect(output.filter((frame) => frame.type === EventType.TOOL_CALL_ARGS)).toHaveLength(1);
    expect(output.filter((frame) => frame.type === EventType.TOOL_CALL_RESULT)).toHaveLength(1);
    expect(output.some((frame) => frame.type === EventType.MESSAGES_SNAPSHOT)).toBe(false);
  });

});
