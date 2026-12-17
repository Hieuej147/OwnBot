import { expect, test } from "vitest";
import { notificationPreview, resolveHeadlessContent } from "./content";
import { unreadChatCount } from "./badge-count";

test("strips markdown and puts a message preview on one line", () => {
  expect(notificationPreview("# **Done**\n> See [the report](https://example.test).\n- [x] `Ready`\n```js\nlet hidden = true;\n```\n***")).toBe("Done See the report. Ready");
  expect(notificationPreview("```\nno text to display\n``` ")).toBe("");
});

const push = { kind: "reply" as const, threadId: "11111111-1111-4111-8111-111111111111",
  groupId: "22222222-2222-4222-8222-222222222222", groupMessageId: "33333333-3333-4333-8333-333333333333" };

test("resolves the exact group message and formats its author, group and preview locally", async () => {
  const base = `/api/channels/${push.groupId}`;
  const messagePath = `${base}/messages/${push.groupMessageId}`;
  const botId = "44444444-4444-4444-8444-444444444444";
  const date = "2026-12-17T00:00:00.000Z";
  const paths: string[] = [];
  const request = async (path: string) => {
    paths.push(path);
    if (path === base) return Response.json({ id: push.groupId, name: "Planning", members: [], instructions: "", leadBotId: null,
      archivedAt: null, createdAt: date, updatedAt: date });
    if (path === messagePath) return Response.json({ id: push.groupMessageId, seq: 1, author: { kind: "bot", botId, name: "Writer" },
      text: "# Ready\nSee **the plan**.", kind: "message", replyToMessageId: null, tasks: [], routing: null, createdAt: date });
    throw new Error("Unexpected request");
  };
  expect(await resolveHeadlessContent(async () => request, push, new AbortController().signal))
    .toEqual({ title: "Writer", subtitle: "Planning", body: "Ready See the plan." });
  expect(paths).toEqual([base, messagePath]);
});

test("falls back to a generic local alert without a saved session or a reachable host", async () => {
  const signal = new AbortController().signal;
  const fallback = { title: "OwnBot", body: "There is an update in your chat" };
  expect(await resolveHeadlessContent(async () => undefined, push, signal)).toEqual(fallback);
  expect(await resolveHeadlessContent(async () => async () => { throw new Error("Offline"); }, push, signal)).toEqual(fallback);
  expect(await resolveHeadlessContent(async () => async () => new Response(null, { status: 401 }), push, signal)).toEqual(fallback);
});

test("truncates long previews without splitting a Unicode code point", () => {
  expect(notificationPreview("🚀".repeat(161))).toBe(`${"🚀".repeat(159)}…`);
});

test("sums each bot's unread chat total across all inbox pages", () => {
  expect(unreadChatCount([{ unreadChats: 2 }, { unreadChats: 0 }, { unreadChats: 7 }])).toBe(9);
  expect(unreadChatCount([])).toBe(0);
  expect(unreadChatCount([{ unreadChats: 2 }, { unreadChats: 7 }], 3)).toBe(12);
  expect(unreadChatCount([], 3)).toBe(3);
});
