import { expect, test } from "vitest";
import { channelAssign, channelCancel, channelHistory, channelReply, channelResult, channelTransfer } from "./channel.ts";

test("existing channel approvals can resume with the legacy assignment payload", () => {
  const recipientBotId = crypto.randomUUID();
  const previous = { recipientBotId, text: "Review the records.", expectedResult: "A list of discrepancies." };
  expect(channelAssign.inputSchema.safeParse(previous).success).toBe(false);
  expect(channelAssign.legacyApprovedInputSchema?.parse(previous)).toEqual({
    recipientAgentId: recipientBotId, task: previous.text, expectedResult: previous.expectedResult, sourceMessageIds: [],
  });
  expect(channelAssign.recoverCommitted).toBeTypeOf("function");
  expect(channelTransfer.recoverCommitted).toBeTypeOf("function");
});

test("the tool registry distinguishes channel reads from audited writes", () => {
  expect(channelHistory).toMatchObject({ name: "channel_history", intent: "read", recordsEffect: false });
  for (const tool of [channelAssign, channelCancel, channelReply, channelResult, channelTransfer]) {
    expect(tool).toMatchObject({ intent: "write", recordsEffect: true });
  }
  expect(channelReply.inputSchema.safeParse({ text: "Can you verify this?" }).success).toBe(false);
  expect(channelCancel.inputSchema.parse({ taskId: "7c434195-914d-4588-a406-351dac04230b" })).toHaveProperty("taskId");
});
