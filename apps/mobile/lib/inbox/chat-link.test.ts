import { expect, test, vi } from "vitest";
import { chatMessageLink, parseChatLink, pendingChatLink, redirectChatLink } from "./chat-link";

const id = "abcdef12-0000-4000-8000-000000000001";

test("accepts only a single chat UUID and normalizes it for navigation", () => {
  expect(parseChatLink(`ownbot://chat/${id.toUpperCase()}`)).toBe(id);
  expect(parseChatLink(`/chat/${id}`)).toBe(id);
  for (const invalid of ["ownbot://chat/invalid", `ownbot://chat/${id}/extra`, `ownbot://chat/${id}?key=example`,
    `https://ownbot.example/chat/${id}`, `ownbot://chat/%2f${id}`, "ownbot://chat/"]) {
    expect(parseChatLink(invalid)).toBeUndefined();
  }
});

test("holds a cold chat link for sign-in and ignores malformed warm links", () => {
  const notified = vi.fn();
  const unsubscribe = pendingChatLink.subscribe(notified);
  try {
    expect(redirectChatLink({ path: `ownbot://chat/${id}`, initial: true })).toBe("/");
    expect(pendingChatLink.current()).toBe(id);
    expect(redirectChatLink({ path: "ownbot://chat/not-an-id", initial: false })).toBeNull();
    expect(notified).toHaveBeenCalledOnce();
    expect(pendingChatLink.take()).toBe(id);
    expect(pendingChatLink.take()).toBeUndefined();
  } finally { unsubscribe(); }
});

test("message search links reuse the chat route with a separate validated message parameter", () => {
  expect(chatMessageLink(id.toUpperCase(), "answer-1")).toEqual({
    pathname: "/chat/[threadId]", params: { threadId: id, messageId: "answer-1" },
  });
  expect(chatMessageLink("invalid", "answer-1")).toBeUndefined();
  expect(chatMessageLink(id, "")).toBeUndefined();
});
