import { expect, test } from "vitest";
import { ChannelAssignInputSchema, ChannelReplyInputSchema, ChannelToolHistoryInputSchema, SendChannelMessageBodySchema, UpdateChannelInputSchema } from "./channels.ts";

test("assignment carries a scoped brief, sources and normalized coordination resources", () => {
  const input = {
    recipientAgentId: crypto.randomUUID(), task: "Check the totals", expectedResult: "An itemized discrepancy report",
    sourceMessageIds: [crypto.randomUUID()], dependencies: [crypto.randomUUID()], resources: ["workspace:/shared/../reports", "none"],
  };
  expect(ChannelAssignInputSchema.parse(input)).toEqual({ ...input, resources: ["workspace:/reports"] });
  expect(ChannelAssignInputSchema.safeParse({ ...input, sourceMessageIds: [] }).success).toBe(false);
  expect(ChannelAssignInputSchema.safeParse({ ...input, expectedResult: "   " }).success).toBe(false);
  expect(ChannelReplyInputSchema.safeParse({ messageId: "foreign-reference", text: "Check the totals" }).success).toBe(false);
});

test("channel inputs preserve the history alias and distinguish clearing from omission", () => {
  const channelId = crypto.randomUUID();
  expect(ChannelToolHistoryInputSchema.parse({ before: 14 })).toEqual({ before: 14 });
  expect(UpdateChannelInputSchema.parse({ channelId, leadAgentId: null, instructions: "" })).toEqual({ channelId, leadAgentId: null, instructions: "" });
  expect(UpdateChannelInputSchema.parse({ channelId })).toEqual({ channelId });
  expect(SendChannelMessageBodySchema.parse({ text: "Status update", operationId: "weekly:report-1" }).replyToMessageId).toBeNull();
});
