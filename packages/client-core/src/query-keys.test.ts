import { describe, expect, test } from "vitest";
import { queryKeys } from "./query-keys.js";

describe("client query keys", () => {
  test("resource ids remain literal tuple members, isolated by resource and bot", () => {
    const id = "a/b?c#d";
    expect(queryKeys.threadMessages(id)).toEqual(["threads", id, "messages"]);
    expect(queryKeys.botMcpGrants(id)).toEqual(["bots", id, "mcp-grants"]);
    expect(queryKeys.threadMessages("other")).not.toEqual(queryKeys.threadMessages(id));
    expect(queryKeys.chat(id)).toEqual(["chat", id]);
    expect(queryKeys.botChats(id)).toEqual(["bot-chats", id]);
    // Invalidating the chat list (a prefix match) must not reach any thread history.
    expect(queryKeys.threadMessages(id).slice(0, queryKeys.chatList.length)).not.toEqual([...queryKeys.chatList]);
  });

  test("usage keys include both inclusive endpoints and the grouping", () => {
    expect(queryKeys.usage({ from: "2026-01-01", to: "2026-01-02", groupBy: "bot" })).toEqual([
      "usage", "2026-01-01", "2026-01-02", "bot",
    ]);
    expect(queryKeys.usage({ from: "2026-01-01", to: "2026-01-02", groupBy: "bot", provider: "claude" })).toEqual([
      "usage", "2026-01-01", "2026-01-02", "bot", "claude",
    ]);
    expect(queryKeys.me).toEqual(["me"]);
    expect(queryKeys.bots).toEqual(["bots"]);
  });
});
