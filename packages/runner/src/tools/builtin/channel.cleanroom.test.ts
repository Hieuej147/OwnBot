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

test("group write tools accept paths and keep the previous attachment-free input valid", () => {
  const messageId = crypto.randomUUID();
  const assignment = { recipientAgentId: crypto.randomUUID(), task: "Review", expectedResult: "Notes", sourceMessageIds: [messageId] };
  const examples = [
    { tool: channelAssign, args: assignment },
    { tool: channelTransfer, args: assignment },
    { tool: channelReply, args: { messageId, text: "Could you review this?" } },
    { tool: channelResult, args: { text: "Here are the results." } },
  ];
  for (const { tool, args } of examples) {
    expect(tool.inputSchema.safeParse(args).success).toBe(true);
    expect(tool.inputSchema.parse({ ...args, paths: ["report.md"] })).toMatchObject({ paths: ["report.md"] });
    expect(tool.inputSchema.safeParse({ ...args, paths: Array.from({ length: 11 }, (_, i) => `file-${i}.txt`) }).success).toBe(false);
  }
});
