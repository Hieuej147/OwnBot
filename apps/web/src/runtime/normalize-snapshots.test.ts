import { EventType, verifyEvents, type BaseEvent } from "@ag-ui/client";
import { from, lastValueFrom, toArray } from "rxjs";
import { describe, expect, test } from "vitest";
import { createSnapshotNormalizer } from "@ownbot/client-core";

const event = (type: EventType, fields: Record<string, unknown> = {}) => ({ type, ...fields }) as BaseEvent;
const call = (id: string, name = "task") => ({ id, type: "function", function: { name, arguments: `{"id":"${id}"}` } });

describe("snapshot normalization for react-ag-ui", () => {
  test("keeps parallel subagent calls in their own lanes and fills streamed text from the final snapshot", async () => {
    const normalize = createSnapshotNormalizer();
    const output = [
      event(EventType.RUN_STARTED, { threadId: "thread", runId: "run" }),
      event(EventType.MESSAGES_SNAPSHOT, { messages: [{ id: "parent", role: "assistant", content: "", toolCalls: [call("task-a"), call("task-b")] }] }),
      event(EventType.SUBAGENT_STARTED, { subagentRunId: "sub-a", name: "a", parentToolCallId: "task-a" }),
      event(EventType.SUBAGENT_STARTED, { subagentRunId: "sub-b", name: "b", parentToolCallId: "task-b" }),
      event(EventType.MESSAGES_SNAPSHOT, { messages: [
        { id: "sub-a-message", role: "assistant", content: "", subagentRunId: "sub-a", toolCalls: [call("sub-a-call")] },
        { id: "sub-b-message", role: "assistant", content: "", subagentRunId: "sub-b", toolCalls: [call("sub-b-call")] },
      ] }),
      event(EventType.TEXT_MESSAGE_START, { messageId: "answer", role: "assistant" }),
      event(EventType.TEXT_MESSAGE_CONTENT, { messageId: "answer", delta: "Part" }),
      event(EventType.TEXT_MESSAGE_END, { messageId: "answer" }),
      event(EventType.MESSAGES_SNAPSHOT, { messages: [{ id: "answer", role: "assistant", content: "Part complete" }] }),
    ].flatMap(normalize);
    const starts = output.filter((frame) => frame.type === EventType.TOOL_CALL_START);
    expect(starts).toHaveLength(4);
    expect(starts[2]).toMatchObject({ toolCallId: "sub-a-call", subagentRunId: "sub-a" });
    expect(starts[3]).toMatchObject({ toolCallId: "sub-b-call", subagentRunId: "sub-b" });
    expect(output.filter((frame) => frame.type === EventType.TEXT_MESSAGE_CONTENT)).toEqual([
      expect.objectContaining({ delta: "Part" }), expect.objectContaining({ delta: " complete" }),
    ]);
    await expect(lastValueFrom(from(output).pipe(verifyEvents(), toArray()))).resolves.toHaveLength(output.length);
  });
});
