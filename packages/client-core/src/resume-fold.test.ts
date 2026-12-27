import { describe, expect, test } from "vitest";
import { EventType, type BaseEvent } from "@ag-ui/client";
import { foldResumeEvents } from "./resume-fold.js";

describe("foldResumeEvents", () => {
  test("folds streamed text into one assistant result", () => {
    const result = foldResumeEvents([
      { type: EventType.TEXT_MESSAGE_START, messageId: "assistant-1", role: "assistant" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "assistant-1", delta: "Hello" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "assistant-1", delta: " world" },
      { type: EventType.RUN_FINISHED, threadId: "thread-1", runId: "run-1", outcome: { type: "success" } },
    ] as BaseEvent[]);

    expect(result).toMatchObject({
      content: [{ type: "text", text: "Hello world" }],
      status: { type: "complete", reason: "unknown" },
    });
  });

  test("folds tool arguments and results into a tool-call part", () => {
    const result = foldResumeEvents([
      { type: EventType.TOOL_CALL_START, toolCallId: "call-1", toolCallName: "lookup" },
      { type: EventType.TOOL_CALL_ARGS, toolCallId: "call-1", delta: '{"q":"weather"}' },
      { type: EventType.TOOL_CALL_END, toolCallId: "call-1" },
      { type: EventType.TOOL_CALL_RESULT, messageId: "tool-1", toolCallId: "call-1", content: "sunny" },
      { type: EventType.RUN_FINISHED, threadId: "thread-1", runId: "run-1", outcome: { type: "success" } },
    ] as BaseEvent[]);

    expect(result.content).toEqual([
      {
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "lookup",
        args: { q: "weather" },
        argsText: '{"q":"weather"}',
        result: "sunny",
      },
    ]);
    expect(result.status).toEqual({ type: "complete", reason: "unknown" });
  });

  test.each(["I will ", ""])("keeps open text before a tool when replaying a run (%j)", (prefix) => {
    const result = foldResumeEvents([
      { type: EventType.TEXT_MESSAGE_START, messageId: "answer", role: "assistant" },
      ...(prefix ? [{ type: EventType.TEXT_MESSAGE_CONTENT, messageId: "answer", delta: prefix }] : []),
      { type: EventType.TOOL_CALL_START, toolCallId: "call-1", toolCallName: "lookup", parentMessageId: "anchor" },
      { type: EventType.TOOL_CALL_END, toolCallId: "call-1" },
      { type: EventType.TOOL_CALL_RESULT, messageId: "tool-1", toolCallId: "call-1", content: "sunny" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "answer", delta: "check the weather." },
      { type: EventType.TEXT_MESSAGE_END, messageId: "answer" },
      { type: EventType.TEXT_MESSAGE_START, messageId: "next", role: "assistant" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "next", delta: "A new message." },
      { type: EventType.TEXT_MESSAGE_END, messageId: "next" },
    ] as BaseEvent[]);
    expect(result.content).toMatchObject([
      { type: "text", text: `${prefix}check the weather.` },
      { type: "tool-call", toolCallId: "call-1", result: "sunny" },
      { type: "text", text: "A new message." },
    ]);
  });

  test("marks a cancelled run incomplete and cancelled", () => {
    expect(foldResumeEvents([{ type: EventType.RUN_ERROR, threadId: "thread-1", runId: "run-1", code: "cancelled", message: "Cancelled" } as BaseEvent]).status)
      .toEqual({ type: "incomplete", reason: "cancelled" });
  });

  test("marks other run errors incomplete with a fixed error", () => {
    expect(foldResumeEvents([{ type: EventType.RUN_ERROR, threadId: "thread-1", runId: "run-1", code: "timeout", message: "server detail" } as BaseEvent]).status)
      .toEqual({ type: "incomplete", reason: "error", error: "The run failed." });
  });

  test("completes an interrupted run before the history reload restores its approval", () => {
    expect(foldResumeEvents([
      { type: EventType.RUN_FINISHED, threadId: "thread-1", runId: "run-1", outcome: { type: "interrupt", interrupts: [{ id: "i", reason: "approved" }] } },
    ] as BaseEvent[]).status).toEqual({ type: "complete", reason: "unknown" });
  });

  test("a plan is one part where it first showed, replaced by each snapshot; a subagent plan is not the run's", () => {
    const snapshot = (statuses: string[], extra: Record<string, unknown> = {}) => ({ type: EventType.ACTIVITY_SNAPSHOT, messageId: "plan-1", activityType: "PLAN", replace: true,
      content: { steps: statuses.map((status, index) => ({ title: `Bước ${index + 1}`, status })) }, ...extra });
    const result = foldResumeEvents([
      snapshot(["in_progress", "pending"]),
      { type: EventType.TEXT_MESSAGE_START, messageId: "assistant-1", role: "assistant" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "assistant-1", delta: "Working" },
      snapshot(["completed", "in_progress"]),
      snapshot(["pending"], { subagentRunId: "sub-1", messageId: "plan-sub" }),
      { ...snapshot(["completed"]), content: { steps: [] } },
      { type: EventType.RUN_FINISHED, threadId: "thread-1", runId: "run-1", outcome: { type: "success" } },
    ] as BaseEvent[]);
    expect(result.content).toEqual([
      { type: "data", name: "agui-activity/PLAN", data: { steps: [{ title: "Bước 1", status: "completed" }, { title: "Bước 2", status: "in_progress" }] } },
      { type: "text", text: "Working" },
    ]);
  });
});
