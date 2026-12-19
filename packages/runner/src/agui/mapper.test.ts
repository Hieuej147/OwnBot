import { describe, expect, test } from "vitest";
import { EventType } from "@ag-ui/core";
import { RunFinishedEventSchema } from "@ag-ui/core/schemas";
import {
  INTERNAL_RUN_ERROR_MESSAGE,
  INTERRUPTED_RUN_ERROR_MESSAGE,
  PROVIDER_RUN_ERROR_MESSAGES,
  type InternalEvent,
  TIMEOUT_RUN_ERROR_MESSAGE,
} from "@ownbot/contracts";
import { approvalInterrupt } from "./interrupts.ts";
import { CLIENT_SAFE_EVENT_TYPES, createAgUiMapper } from "./mapper.ts";

function feed(events: InternalEvent[]) {
  const mapper = createAgUiMapper();
  return events.flatMap((event) => mapper.map(event));
}

describe("ag-ui mapper", () => {
  test("emits only client-supported events in order", () => {
    const out = feed([
      { type: "run.started", payload: { threadId: "t", runId: "r" } },
      {
        type: "thread.message.created",
        payload: { threadId: "t", runId: "r", messageId: "m", role: "assistant" },
      },
      {
        type: "thread.progress",
        payload: { threadId: "t", runId: "r", messageId: "m", delta: "hi" },
      },
      { type: "run.completed", payload: { threadId: "t", runId: "r" } },
    ]);

    expect(out.map((event) => event.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    for (const event of out) {
      expect(CLIENT_SAFE_EVENT_TYPES.has(event.type)).toBe(true);
    }
  });

  test("closes open messages before RUN_ERROR", () => {
    const out = feed([
      {
        type: "thread.message.created",
        payload: { threadId: "t", runId: "r", messageId: "m", role: "assistant" },
      },
      { type: "run.failed", payload: { threadId: "t", runId: "r", message: "boom" } },
    ]);

    expect(out.map((event) => event.type)).toEqual([
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_ERROR,
    ]);
  });

  test("RUN_ERROR carries why the run ended: provider, internal or cancelled", () => {
    const errors = feed([
      { type: "run.failed", payload: { threadId: "t", runId: "r", message: "provider error: 500", code: "provider" } },
      { type: "run.failed", payload: { threadId: "t", runId: "r", message: "boom" } },
      { type: "run.cancelled", payload: { threadId: "t", runId: "r" } },
    ]);

    expect(errors).toEqual([
      { type: EventType.RUN_ERROR, message: PROVIDER_RUN_ERROR_MESSAGES.other, code: "provider" },
      { type: EventType.RUN_ERROR, message: INTERNAL_RUN_ERROR_MESSAGE, code: "internal" },
      { type: EventType.RUN_ERROR, message: "cancelled by user", code: "cancelled" },
    ]);
  });

  test("an internal failure never forwards its message, with or without an explicit code", () => {
    const sentinel = "SENTINEL-mapper-7f3a";
    const errors = feed([
      { type: "run.failed", payload: { threadId: "t", runId: "r", message: `Failed query: x\nparams: ${sentinel}` } },
      { type: "run.failed", payload: { threadId: "t", runId: "r", message: sentinel, code: "internal" } },
    ]);

    expect(errors).toEqual([
      { type: EventType.RUN_ERROR, message: INTERNAL_RUN_ERROR_MESSAGE, code: "internal" },
      { type: EventType.RUN_ERROR, message: INTERNAL_RUN_ERROR_MESSAGE, code: "internal" },
    ]);
    expect(JSON.stringify(errors)).not.toContain(sentinel);
  });

  test("an interrupted run gets the fixed interrupted message, never its own", () => {
    const sentinel = "SENTINEL-interrupted-2b7c";
    const errors = feed([{ type: "run.failed", payload: { threadId: "t", runId: "r", message: sentinel, code: "interrupted" } }]);

    expect(errors).toEqual([{ type: EventType.RUN_ERROR, message: INTERRUPTED_RUN_ERROR_MESSAGE, code: "interrupted" }]);
  });

  test("a run past its time limit gets the fixed timeout message, never its own", () => {
    const sentinel = "SENTINEL-timeout-5d1a";
    const errors = feed([{ type: "run.failed", payload: { threadId: "t", runId: "r", message: sentinel, code: "timeout" } }]);

    expect(errors).toEqual([{ type: EventType.RUN_ERROR, message: TIMEOUT_RUN_ERROR_MESSAGE, code: "timeout" }]);
  });

  test("a delta for a message never opened opens it first", () => {
    const out = feed([
      { type: "thread.progress", payload: { threadId: "t", runId: "r", messageId: "m", delta: "Hel" } },
      { type: "thread.progress", payload: { threadId: "t", runId: "r", messageId: "m", delta: "lo" } },
      { type: "run.completed", payload: { threadId: "t", runId: "r" } },
    ]);

    expect(out.map((event) => event.type)).toEqual([
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    expect(out[0]).toEqual({ type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" });
  });

  test("never emits STEP_* or RUN_CANCELLED", () => {
    const out = feed([
      { type: "run.started", payload: { threadId: "t", runId: "r" } },
      { type: "run.completed", payload: { threadId: "t", runId: "r" } },
    ]);

    for (const event of out) {
      expect(event.type.startsWith("STEP_")).toBe(false);
      expect(event.type).not.toBe("RUN_CANCELLED");
    }
  });

  const ids = { threadId: "t", runId: "r" };

  test("tool calls: START names the parent message, ARGS and END only while open, RESULT carries an error in metadata.ownbot", () => {
    const out = feed([
      { type: "run.started", payload: ids },
      { type: "tool.call.args", payload: { ...ids, toolCallId: "c1", delta: "early" } },
      { type: "tool.call.started", payload: { ...ids, toolCallId: "c1", toolName: "get_current_time", parentMessageId: "m1" } },
      { type: "tool.call.args", payload: { ...ids, toolCallId: "c1", delta: "{}" } },
      { type: "tool.call.ended", payload: { ...ids, toolCallId: "c1" } },
      { type: "tool.call.args", payload: { ...ids, toolCallId: "c1", delta: " late" } },
      { type: "tool.call.ended", payload: { ...ids, toolCallId: "c1" } },
      { type: "tool.call.result", payload: { ...ids, messageId: "t1", toolCallId: "c1", content: "{}" } },
      {
        type: "tool.call.result",
        payload: { ...ids, messageId: "t2", toolCallId: "c2", content: "unknown tool", error: "unknown_tool" },
      },
      { type: "run.completed", payload: ids },
    ]);

    expect(out).toEqual([
      expect.objectContaining({ type: EventType.RUN_STARTED }),
      { type: EventType.TOOL_CALL_START, toolCallId: "c1", toolCallName: "get_current_time", parentMessageId: "m1" },
      { type: EventType.TOOL_CALL_ARGS, toolCallId: "c1", delta: "{}" },
      { type: EventType.TOOL_CALL_END, toolCallId: "c1" },
      { type: EventType.TOOL_CALL_RESULT, messageId: "t1", toolCallId: "c1", content: "{}", role: "tool" },
      {
        type: EventType.TOOL_CALL_RESULT,
        messageId: "t2",
        toolCallId: "c2",
        content: "unknown tool",
        role: "tool",
        metadata: { ownbot: { error: "unknown_tool" } },
      },
      expect.objectContaining({ type: EventType.RUN_FINISHED }),
    ]);
  });

  test("a message ends once with thread.message.ended; the run's end closes open calls and messages", () => {
    const out = feed([
      { type: "run.started", payload: ids },
      { type: "thread.message.created", payload: { ...ids, messageId: "m1", role: "assistant" } },
      { type: "thread.message.ended", payload: { ...ids, messageId: "m1" } },
      { type: "thread.message.ended", payload: { ...ids, messageId: "m1" } },
      { type: "thread.message.created", payload: { ...ids, messageId: "m2", role: "assistant" } },
      { type: "tool.call.started", payload: { ...ids, toolCallId: "c9", toolName: "x", parentMessageId: "m2" } },
      { type: "run.failed", payload: { ...ids, message: "boom", code: "provider" } },
    ]);

    expect(out.map((event) => [event.type, (event as { messageId?: string; toolCallId?: string }).messageId ?? (event as { toolCallId?: string }).toolCallId])).toEqual([
      [EventType.RUN_STARTED, undefined],
      [EventType.TEXT_MESSAGE_START, "m1"],
      [EventType.TEXT_MESSAGE_END, "m1"],
      [EventType.TEXT_MESSAGE_START, "m2"],
      [EventType.TOOL_CALL_START, "c9"],
      [EventType.TOOL_CALL_END, "c9"],
      [EventType.TEXT_MESSAGE_END, "m2"],
      [EventType.RUN_ERROR, undefined],
    ]);
  });

  test("an interrupted run closes what is open, then RUN_FINISHED carries the interrupts (AG-UI schema)", () => {
    const interrupt = approvalInterrupt({
      id: "i1",
      botId: "b",
      threadId: "t",
      runId: "r",
      toolCallId: "c1",
      toolName: "rename_thread",
      expiresAt: new Date("2026-10-20T00:00:00.000Z"),
    });
    const out = feed([
      { type: "thread.message.created", payload: { ...ids, messageId: "m1", role: "assistant" } },
      { type: "tool.call.started", payload: { ...ids, toolCallId: "c1", toolName: "rename_thread", parentMessageId: "m1" } },
      { type: "run.interrupted", payload: { ...ids, interrupts: [interrupt] } },
    ]);

    expect(out.slice(2)).toEqual([
      { type: EventType.TOOL_CALL_END, toolCallId: "c1" },
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" },
      {
        type: EventType.RUN_FINISHED,
        threadId: "t",
        runId: "r",
        outcome: {
          type: "interrupt",
          interrupts: [
            {
              id: "i1",
              reason: "tool_call",
              message: "Allow the assistant to run rename_thread?",
              toolCallId: "c1",
              responseSchema: {
                type: "object",
                properties: { approved: { type: "boolean" }, reason: { type: "string" } },
                required: ["approved"],
              },
              expiresAt: "2026-10-20T00:00:00.000Z",
              metadata: {
                ownbot: { kind: "approval_required", botId: "b", threadId: "t", runId: "r", toolCallId: "c1", toolName: "rename_thread" },
              },
            },
          ],
        },
      },
    ]);
    expect(RunFinishedEventSchema.parse(out.at(-1))).toEqual(out.at(-1));
  });

  test("tool.call.state becomes a REASONING_ENCRYPTED_VALUE about the call, its source in metadata.ownbot (not a client type)", () => {
    const mapper = createAgUiMapper();
    const source = { kind: "local" as const, provider: "openai-compatible", baseOrigin: "https://llm.example", model: "m" };
    expect(mapper.map({ type: "tool.call.state", payload: { threadId: "t", runId: "r", toolCallId: "c1", value: "V", source } })).toEqual([
      { type: EventType.REASONING_ENCRYPTED_VALUE, subtype: "tool-call", entityId: "c1", encryptedValue: "V", metadata: { ownbot: { source } } },
    ]);
    expect(CLIENT_SAFE_EVENT_TYPES.has(EventType.REASONING_ENCRYPTED_VALUE)).toBe(false);
  });
});
