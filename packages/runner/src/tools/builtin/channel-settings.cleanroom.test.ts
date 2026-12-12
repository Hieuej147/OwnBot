import { expect, test } from "vitest";
import { channelAddMember, channelRemoveMember, channelSetInstructions } from "./channel-settings.ts";

test("membership and instructions use effectful tools with distinct payloads", () => {
  const agentId = crypto.randomUUID();
  for (const tool of [channelAddMember, channelRemoveMember]) {
    expect(tool).toMatchObject({ intent: "write", recordsEffect: true });
    expect(tool.inputSchema.parse({ agentId })).toEqual({ agentId });
    expect(tool.inputSchema.safeParse({ agentId, channelId: crypto.randomUUID() }).success).toBe(false);
  }
  expect(channelSetInstructions.inputSchema.parse({ instructions: "" })).toEqual({ instructions: "" });
  expect(channelSetInstructions.inputSchema.safeParse({}).success).toBe(false);
});
