import { expect, test } from "vitest";
import { chatRows, orderedChats, type Inbox } from "./inbox";

const bot: Inbox["bots"][number] = {
  id: "00000000-0000-4000-8000-000000000001", name: "Garden assistant", color: "#123456", avatar: null,
  archivedAt: null, pinned: false, activity: { running: null, lastFailure: null },
};
const chat = (id: string, title: string | null, updatedAt: string) => ({ id, botId: bot.id, title, updatedAt, createdAt: updatedAt, archivedAt: null });
const older = chat("a", "Planning", "2026-10-01T00:00:00.000Z");
const newer = chat("b", null, "2026-10-02T00:00:00.000Z");
const newest = chat("c", "Notes", "2026-10-03T00:00:00.000Z");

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
