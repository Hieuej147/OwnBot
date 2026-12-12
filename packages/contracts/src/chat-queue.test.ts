import { expect, test } from "vitest";
import { ChatQueueResponseSchema, EditChatMessageSchema, EnqueueChatMessageSchema } from "./chat-queue.ts";
import { ThreadHistoryResponseSchema } from "./thread-history.ts";

test("queue submissions normalize UUIDs and validate the entire message", () => {
  const messageId = crypto.randomUUID().toUpperCase();
  const text = "x".repeat(100_000);
  expect(EnqueueChatMessageSchema.parse({ messageId, text })).toEqual({ messageId: messageId.toLowerCase(), text });
  for (const invalid of [" ", "x\0y", text + "x"]) {
    expect(EnqueueChatMessageSchema.safeParse({ messageId, text: invalid }).success).toBe(false);
    expect(EditChatMessageSchema.safeParse({ text: invalid }).success).toBe(false);
  }
  expect(EnqueueChatMessageSchema.safeParse({ messageId: "wrong", text }).success).toBe(false);
  expect(EditChatMessageSchema.safeParse({ text, status: "sent" }).success).toBe(false);
  expect(ChatQueueResponseSchema.parse({ status: "steered" })).toEqual({ status: "steered" });
});

test("thread history validates pending queue statuses and reasons", () => {
  const history = { messages: [], headId: null };
  const row = { id: crypto.randomUUID(), text: "next", status: "queued", reason: "provider_unsupported" };
  expect(ThreadHistoryResponseSchema.parse({ ...history, queue: [row] }).queue).toEqual([row]);
  expect(ThreadHistoryResponseSchema.safeParse({ ...history, queue: [{ ...row, status: "sent" }] }).success).toBe(false);
  expect(ThreadHistoryResponseSchema.safeParse({ ...history, queue: [{ ...row, reason: "unexpected" }] }).success).toBe(false);
  expect(ThreadHistoryResponseSchema.parse(history).queue).toBeUndefined();
});
