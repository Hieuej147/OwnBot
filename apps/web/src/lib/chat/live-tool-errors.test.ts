import { EventType, type BaseEvent } from "@ag-ui/client";
import { describe, expect, test } from "vitest";
import { liveToolError, noteToolResult } from "./live-tool-errors";

const result = (toolCallId: string, error?: string): BaseEvent =>
  ({
    type: EventType.TOOL_CALL_RESULT,
    messageId: "m1",
    toolCallId,
    content: "tool failed",
    role: "tool",
    ...(error !== undefined ? { metadata: { ownbot: { error } } } : {}),
  }) as BaseEvent;

describe("live tool errors", () => {
  test("the error code of a failed result is kept for its thread and call", () => {
    noteToolResult("t1", result("c1", "failed"));
    expect(liveToolError("t1", "c1")).toBe("failed");
  });

  test("another thread, another call and an unknown thread see nothing", () => {
    noteToolResult("t2", result("c2", "refused"));
    expect(liveToolError("t3", "c2")).toBeUndefined();
    expect(liveToolError("t2", "c9")).toBeUndefined();
    expect(liveToolError(undefined, "c2")).toBeUndefined();
  });

  test("a result without an error, other events and malformed metadata note nothing", () => {
    noteToolResult("t4", result("c4"));
    noteToolResult("t4", { type: EventType.RUN_FINISHED } as BaseEvent);
    noteToolResult("t4", { ...result("c5"), metadata: { ownbot: { error: 7 } } } as BaseEvent);
    noteToolResult("t4", { ...result("c6"), metadata: "x" } as unknown as BaseEvent);
    for (const id of ["c4", "c5", "c6"]) expect(liveToolError("t4", id)).toBeUndefined();
  });
});
