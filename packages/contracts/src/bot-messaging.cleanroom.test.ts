import { expect, test } from "vitest";
import { BotMessageOriginSchema, InterruptAgentInputSchema, QueueBotMessageSchema } from "./bot-messaging.ts";

test("send preserves an explicit notification and an optional delivery reference", () => {
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  const request = { recipientAgentIds: ids, text: "The draft is signed.", paths: ["draft.txt"] };
  expect(QueueBotMessageSchema.parse(request)).toEqual(request);
  const deliveryId = crypto.randomUUID();
  const notification = { ...request, expectsReply: false, replyToMessageId: deliveryId };
  expect(QueueBotMessageSchema.parse(notification)).toEqual(notification);
  expect(QueueBotMessageSchema.parse({ ...request, replyToMessageId: null }).replyToMessageId).toBeNull();
  for (const input of [{ recipientAgentIds: [] }, { text: " \t" }, { text: "invalid\0body" }, { replyToMessageId: "bad" }]) {
    expect(QueueBotMessageSchema.safeParse({ ...request, ...input }).success).toBe(false);
  }
  expect(QueueBotMessageSchema.safeParse({ ...request, senderBotId: ids[1] }).success).toBe(false);
});

test("interrupt reason is optional and an origin comes from a delivery", () => {
  const agentId = crypto.randomUUID();
  expect(InterruptAgentInputSchema.parse({ agentId, reason: "  The scope changed  " })).toEqual({ agentId, reason: "The scope changed" });
  expect(InterruptAgentInputSchema.safeParse({ agentId, reason: " " }).success).toBe(false);
  expect(BotMessageOriginSchema.safeParse({ senderBotId: agentId, senderName: "Surveyor", expectsReply: false }).success).toBe(false);
});
