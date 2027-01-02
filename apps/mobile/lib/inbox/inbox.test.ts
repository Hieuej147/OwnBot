import { expect, test, vi } from "vitest";
import type { HostRequest } from "../api/host";
import { chatRows, inboxRows, listBots, orderedChats, type Inbox } from "./inbox";

const bot: Inbox["bots"][number] = {
  id: "00000000-0000-4000-8000-000000000001", name: "Garden assistant", color: "#123456", avatar: null,
  unreadChats: 0, archivedAt: null, pinned: false, pendingApprovals: 0, lastActivityAt: null, activity: { running: null, lastFailure: null, chats: [] },
};
const chat = (id: string, title: string | null, updatedAt: string) => ({ id, botId: bot.id, title, updatedAt, createdAt: updatedAt, archivedAt: null, unread: false });
const older = chat("a", "Planning", "2026-10-01T00:00:00.000Z");
const newer = chat("b", null, "2026-10-02T00:00:00.000Z");
const newest = chat("c", "Notes", "2026-10-03T00:00:00.000Z");

test("preserves the approval deadline when parsing the mobile bot roster", async () => {
  const pendingApprovalsExpireAt = "2026-10-03T00:01:00Z";
  const request = vi.fn<HostRequest>(async () => Response.json({ bots: [{
    ...bot, description: "", instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "on",
    runtime: { kind: "cli", provider: "claude" }, position: 0, memoryLimit: 50, memoryReviewInterval: 0,
    createdAt: newest.createdAt, updatedAt: newest.updatedAt, lastMessagePreview: null,
    pendingApprovals: 1, pendingApprovalsExpireAt,
  }] }));
  expect(await listBots(request, new AbortController().signal)).toMatchObject([{ pendingApprovalsExpireAt }]);
});

test("orders chats by latest activity, removes duplicate page rows and hides archived chats", () => {
  expect(orderedChats([older, newest, newer, { ...newest, updatedAt: older.updatedAt }, { ...newest, id: "d", archivedAt: older.updatedAt }]))
    .toEqual([newest, newer, older]);
});

test("matches chat titles or bot names without case or extra spaces", () => {
  const inbox = { bots: [bot], threads: [older, newer, newest] };
  expect(chatRows(inbox, "  GARDEN ").map(({ title }) => title)).toEqual(["Notes", "New chat", "Planning"]);
  expect(chatRows(inbox, "plan").map(({ thread }) => thread.id)).toEqual([older.id]);
  expect(chatRows(inbox, "missing")).toEqual([]);
});

test("groups take their place among the chats and answer the search by name", () => {
  const chat = (id: string, updatedAt: string) => ({ thread: { id, botId: "bot", title: null, createdAt: updatedAt, updatedAt, archivedAt: null, unread: false } });
  const chats = [chat("a", "2026-12-03T00:00:00.000Z"), chat("b", "2026-12-01T00:00:00.000Z")];
  const group = { id: "g", name: "Launch team", updatedAt: "2026-12-02T00:00:00.000Z" };
  expect(inboxRows(chats, [group], "").map(({ key }) => key)).toEqual(["a", "g", "b"]);
  expect(inboxRows([], [group], " LAUNCH ").map(({ key }) => key)).toEqual(["g"]);
  expect(inboxRows([], [group], "other")).toEqual([]);
});
