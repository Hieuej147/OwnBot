import { describe, expect, test } from "vitest";
import type { Bot } from "../api/bots";
import { chatTarget, mainChatBot } from "./use-chat-controller";

const bot = (id: string, lastActivityAt: string | null = null): Bot => ({ id, name: id, description: "", instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "on", runtime: { kind: "cli", provider: null }, color: "#000000", avatar: null, pinned: false, lastActivityAt, lastMessagePreview: null, activity: { running: null, lastFailure: null, chats: [] }, unreadChats: 0, pendingApprovals: 0 });
const bots = [bot("other"), bot("recent", "2026-11-01T00:00:00.000Z"), bot("older", "2026-10-01T00:00:00.000Z")];
const base = { locationKey: "k1", bots, adopted: undefined, lookup: "loading" as const };

describe("chatTarget", () => {
  test("a new chat uses the bot the URL names, else the most recently active bot, keyed by the history entry", () => {
    expect(chatTarget({ ...base, chat: { kind: "new", botId: "other" } })).toMatchObject({ status: "ready", bot: { id: "other" }, threadId: undefined, session: "new:k1" });
    expect(chatTarget({ ...base, chat: { kind: "new" } })).toMatchObject({ status: "ready", bot: { id: "recent" } });
    expect(chatTarget({ ...base, chat: { kind: "new", botId: "archived-or-foreign" } })).toMatchObject({ status: "ready", bot: { id: "recent" } });
    expect(chatTarget({ ...base, chat: { kind: "new" }, bots: [] })).toEqual({ status: "missing" });
    // Without any chat yet, the first bot in the roster opens.
    expect(chatTarget({ ...base, chat: { kind: "new" }, bots: [bot("a"), bot("b")] })).toMatchObject({ status: "ready", bot: { id: "a" } });
  });

  test("a main chat opens its bot's default thread, or a new chat when the bot has none", () => {
    expect(mainChatBot({ kind: "main" }, bots)?.id).toBe("recent");
    expect(mainChatBot({ kind: "main", botId: "other" }, bots)?.id).toBe("other");
    expect(mainChatBot({ kind: "main", botId: "archived-or-foreign" }, bots)).toBeUndefined();
    expect(chatTarget({ ...base, chat: { kind: "main", botId: "other" } })).toEqual({ status: "loading" });
    expect(chatTarget({ ...base, chat: { kind: "main", botId: "other" }, main: { threadId: "inbox" } })).toEqual({ status: "redirect", to: "/c/inbox" });
    expect(chatTarget({ ...base, chat: { kind: "main" }, main: { threadId: null } })).toEqual({ status: "redirect", to: "/c/new?bot=recent" });
    expect(chatTarget({ ...base, chat: { kind: "main", botId: "other" }, main: "error" })).toEqual({ status: "error" });
    expect(chatTarget({ ...base, chat: { kind: "main", botId: "archived-or-foreign" }, main: { threadId: "x" } })).toEqual({ status: "missing" });
  });

  test("a stored chat waits for its bot from the server and keeps one session per thread", () => {
    const chat = { kind: "thread" as const, threadId: "t1" };
    expect(chatTarget({ ...base, chat })).toEqual({ status: "loading" });
    expect(chatTarget({ ...base, chat, bots: undefined })).toEqual({ status: "loading" });
    expect(chatTarget({ ...base, chat, lookup: { botId: "other" } })).toMatchObject({ status: "ready", bot: { id: "other" }, threadId: "t1", session: "thread:t1" });
    expect(chatTarget({ ...base, chat, lookup: "missing" })).toEqual({ status: "missing" });
    expect(chatTarget({ ...base, chat, lookup: "error" })).toEqual({ status: "error" });
    // The thread's bot was archived: it is not in the bot list, so the chat does not open.
    expect(chatTarget({ ...base, chat, lookup: { botId: "gone" } })).toEqual({ status: "missing" });
  });

  test("a new chat that got its thread keeps its session, so the running chat is not rebuilt", () => {
    const fresh = chatTarget({ ...base, chat: { kind: "new", botId: "other" } });
    const stored = chatTarget({ ...base, locationKey: "k2", chat: { kind: "thread", threadId: "t9" }, adopted: { botId: "other", session: "new:k1" } });
    expect(stored).toMatchObject({ status: "ready", bot: { id: "other" }, threadId: "t9" });
    expect(stored.status === "ready" && fresh.status === "ready" && stored.session === fresh.session).toBe(true);
  });

  test("a stored chat with an adopted session still shows the missing view after removal", () => {
    expect(chatTarget({ ...base, chat: { kind: "thread", threadId: "t9" },
      adopted: { botId: "other", session: "new:k1" }, lookup: "missing" })).toEqual({ status: "missing" });
  });
});
