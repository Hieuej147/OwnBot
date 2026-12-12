import { MessageSchema, ToolCallResultEventSchema } from "@ag-ui/core/schemas";
import { toAgUiMessage } from "@ownbot/core";
import { describe, expect, test } from "vitest";

/** Stored messages must still replay as valid AG-UI messages. */
describe("toAgUiMessage conforms to @ag-ui/core", () => {
  test.each([
    { id: "u1", role: "user", content: { text: "xin chào" } },
    { id: "u0", role: "user", content: "legacy" },
    { id: "s1", role: "system", content: { text: "be brief" } },
    { id: "a1", role: "assistant", content: { text: "hi" } },
    {
      id: "a2",
      role: "assistant",
      content: {
        text: "",
        toolCalls: [{ id: "tc1", type: "function", function: { name: "rename_thread", arguments: '{"title":"日本"}' } }],
      },
    },
    { id: "t1", role: "tool", content: { toolCallId: "tc1", content: "rejected", error: "rejected" } },
    { id: "t2", role: "tool", content: { toolCallId: "tc2", content: "42" } },
  ])("$role $id", (row) => {
    const message = toAgUiMessage(row);
    expect(MessageSchema.parse(message)).toEqual(message);
  });

  test("a TOOL_CALL_RESULT may carry the result error in metadata.ownbot", () => {
    const frame = {
      type: "TOOL_CALL_RESULT",
      messageId: "t1",
      toolCallId: "tc1",
      content: "The user rejected this action.",
      role: "tool",
      metadata: { ownbot: { error: "rejected" } },
    };
    expect(ToolCallResultEventSchema.parse(frame)).toEqual(frame);
  });
});
