import { afterEach, describe, expect, test, vi } from "vitest";
import { configureApiClient } from "./client.ts";
import { listBots, updateBotAppearance } from "./bots.ts";
import { createThread, getThread, listChats, listThreads, renameThread } from "./threads.ts";
import { addReaction, removeReaction } from "./reactions.ts";
import { searchMessages } from "./search.ts";
import { getUsage } from "./usage.ts";
import { allowToolForBot } from "./policy-rules.ts";
import { listMcpServers } from "./mcp-servers.ts";
import { putConnectionGrant } from "./connections.ts";
import { signOut } from "./auth.ts";
import { hookUrl } from "./routines.ts";
import { messagingUrl } from "./messaging.ts";

afterEach(() => vi.unstubAllGlobals());

describe("API response contracts", () => {
  test.each([
    ["bots list", () => listBots()],
    ["bot appearance", () => updateBotAppearance("bot", { color: "#123456" })],
    ["threads list", () => listThreads("bot")],
    ["chat list", () => listChats()],
    ["chat", () => getThread("thread")],
    ["thread create", () => createThread("bot")],
    ["thread rename", () => renameThread("thread", "Title")],
    ["reaction add", () => addReaction("thread", "message", "👍")],
    ["reaction remove", () => removeReaction("thread", "message", "👍")],
    ["search", () => searchMessages("word")],
    ["usage", () => getUsage({ from: "2026-01-01", to: "2026-01-02", groupBy: "day" })],
    ["policy", () => allowToolForBot("bot", "rename_thread")],
    ["MCP list", () => listMcpServers()],
    ["connection grant", () => putConnectionGrant("bot", "connection", { allowAllTools: true, allowedTools: [] })],
    ["sign out", () => signOut()],
  ])("%s rejects a successful but malformed JSON response", async (_name, call) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
    await expect(call()).rejects.toMatchObject({ name: "ZodError" });
  });

  test("sign out sends a JSON body, which better-auth requires once a proxy gives the POST a body stream", async () => {
    const fetch = vi.fn(async () => Response.json({ success: true }));
    vi.stubGlobal("fetch", fetch);
    await signOut();
    const [, init] = fetch.mock.calls[0] as unknown as [unknown, RequestInit];
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
    expect(init.body).toBe("{}");
  });

  test("public integration URLs use the configured origin and API prefix without a browser global", () => {
    const previous = configureApiClient({ origin: "https://ownbot.example", baseUrl: "/prefix" });
    try {
      expect(hookUrl("a/b", "github")).toBe("https://ownbot.example/prefix/api/bots/a%2Fb/github");
      expect(messagingUrl("slack", "a/b")).toBe("https://ownbot.example/prefix/api/messaging/slack/a%2Fb");
    } finally {
      configureApiClient(previous);
    }
  });
});
