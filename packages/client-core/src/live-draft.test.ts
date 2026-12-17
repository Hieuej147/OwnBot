import { describe, expect, test } from "vitest";
import { EventType, type BaseEvent } from "@ag-ui/client";
import { liveDraft } from "./live-draft.js";

const text = (messageId: string, ...deltas: string[]) => [
  { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
  ...deltas.map((delta) => ({ type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta })),
] as BaseEvent[];

describe("liveDraft", () => {
  test("shows the text a running member has written so far", () => {
    expect(liveDraft(text("a", "Đang ", "viết"))).toEqual({ text: "Đang viết", step: null, plan: null, finished: false });
  });

  test("names the tool a member is using until its result arrives", () => {
    const calling = [
      ...text("a", "Checking."),
      { type: EventType.TOOL_CALL_START, toolCallId: "call-1", toolCallName: "fetch_url" },
    ] as BaseEvent[];
    expect(liveDraft(calling)).toEqual({ text: "Checking.", step: { kind: "tool", name: "fetch_url" }, plan: null, finished: false });
    const answered = [...calling, { type: EventType.TOOL_CALL_RESULT, messageId: "tool-1", toolCallId: "call-1", content: "ok" }] as BaseEvent[];
    expect(liveDraft(answered).step).toBeNull();
  });

  test("reports thinking while the latest part is reasoning", () => {
    const thinking = [
      { type: EventType.REASONING_MESSAGE_START, messageId: "r", role: "assistant" },
      { type: EventType.REASONING_MESSAGE_CONTENT, messageId: "r", delta: "plan" },
    ] as BaseEvent[];
    expect(liveDraft(thinking)).toEqual({ text: "", step: { kind: "thinking" }, plan: null, finished: false });
  });

  test("joins separate text messages and marks a terminal run finished", () => {
    const events = [
      ...text("a", "First."),
      ...text("b", "Second."),
      { type: EventType.RUN_FINISHED, threadId: "t", runId: "r", outcome: { type: "success" } },
    ] as BaseEvent[];
    expect(liveDraft(events)).toEqual({ text: "First.\n\nSecond.", step: null, plan: null, finished: true });
  });

  test("a failed run is finished too", () => {
    const events = [{ type: EventType.RUN_ERROR, message: "boom", code: "failed" }] as BaseEvent[];
    expect(liveDraft(events).finished).toBe(true);
  });
});

test("carries the latest plan the run showed", () => {
  const plan = (status: string) => ({ type: EventType.ACTIVITY_SNAPSHOT, messageId: "p", activityType: "PLAN", replace: true, content: { steps: [{ title: "Viết", status }] } });
  const events = [plan("in_progress"), ...text("a", "Đang viết"), plan("completed")] as BaseEvent[];
  expect(liveDraft(events).plan).toEqual({ steps: [{ title: "Viết", status: "completed" }] });
});
