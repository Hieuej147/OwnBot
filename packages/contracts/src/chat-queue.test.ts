import { expect, test } from "vitest";
import { ChatQueueResponseSchema, EditChatMessageSchema, EnqueueChatMessageSchema } from "./chat-queue.ts";
import { ThreadHistoryResponseSchema } from "./thread-history.ts";

test("queue submissions normalize UUIDs and validate the entire message", () => {
  const messageId = crypto.randomUUID().toUpperCase();
  const text = "x".repeat(100_000);
  expect(EnqueueChatMessageSchema.parse({ messageId, text })).toEqual({ messageId: messageId.toLowerCase(), text });
  for (const invalid of [" ", "x\0y", text + "x"]) {
    expect(EnqueueChatMessageSchema.safeParse({ messageId, text: invalid }).success).toBe(false);
    expect(EditChatMessageSchema.safeParse({ text: invalid }).success).toBe(invalid === " ");
  }
  expect(EnqueueChatMessageSchema.safeParse({ messageId: "wrong", text }).success).toBe(false);
  expect(EditChatMessageSchema.safeParse({ text, status: "sent" }).success).toBe(false);
  expect(ChatQueueResponseSchema.parse({ status: "steered" })).toEqual({ status: "steered" });
});

test("a file-only queue item accepts owned artifact IDs on input and file metadata on output", () => {
  const messageId = crypto.randomUUID();
  const artifactId = crypto.randomUUID();
  const attachments = [{ artifactId, name: "notes.txt", mediaType: "text/plain", sizeBytes: 4 }];
  expect(EnqueueChatMessageSchema.parse({ messageId, text: "", artifactIds: [artifactId] })).toMatchObject({ text: "" });
  expect(EnqueueChatMessageSchema.safeParse({ messageId, text: "", artifactIds: [artifactId, artifactId] }).success).toBe(false);
  expect(EnqueueChatMessageSchema.safeParse({ messageId, text: "", attachments }).success).toBe(false);
  const row = { id: messageId, text: "", status: "queued", reason: null, attachments };
  expect(ThreadHistoryResponseSchema.parse({ messages: [], headId: null, queue: [row] }).queue).toEqual([row]);
  expect(ThreadHistoryResponseSchema.safeParse({ messages: [], headId: null, queue: [{ ...row, status: "steering" }] }).success).toBe(false);
});

test("thread history validates pending queue statuses and reasons", () => {
  const history = { messages: [], headId: null };
  const row = { id: crypto.randomUUID(), text: "next", status: "queued", reason: "provider_unsupported" };
  expect(ThreadHistoryResponseSchema.parse({ ...history, queue: [row] }).queue).toEqual([row]);
  expect(ThreadHistoryResponseSchema.safeParse({ ...history, queue: [{ ...row, status: "sent" }] }).success).toBe(false);
  expect(ThreadHistoryResponseSchema.safeParse({ ...history, queue: [{ ...row, reason: "unexpected" }] }).success).toBe(false);
  expect(ThreadHistoryResponseSchema.parse(history).queue).toBeUndefined();
});
