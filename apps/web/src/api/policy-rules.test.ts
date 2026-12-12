import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { allowToolForBot } from "./policy-rules.ts";

const BOT = "11111111-2222-4333-8444-555555555555";

const fetchMock = vi.fn(
  async (_input: RequestInfo | URL, _init?: RequestInit) =>
    new Response(JSON.stringify({ rule: { id: "r", label: "always allow: rename_thread", match: { tools: ["rename_thread"] }, createdAt: "2026-11-11T00:00:00.000Z" } }), { status: 201 }),
);

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockClear();
  vi.unstubAllGlobals();
});

describe("policy rules API client", () => {
  test("allowToolForBot posts only the tool name to the bot's rules", async () => {
    await allowToolForBot(BOT, "rename_thread");

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`/api/bots/${BOT}/policy-rules`);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ tool: "rename_thread" });
  });

  test("an existing rule (200) counts as saved", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ rule: { id: "r", label: "always allow: rename_thread", match: { tools: ["rename_thread"] }, createdAt: "2026-11-11T00:00:00.000Z" } }), { status: 200 }));
    await expect(allowToolForBot(BOT, "rename_thread")).resolves.toBeUndefined();
  });

  test("fetch_url sends an approval id, never a client host", async () => {
    const interruptId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    await allowToolForBot(BOT, "fetch_url", interruptId);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ tool: "fetch_url", interruptId });
  });

  test("allowToolForBot rejects when the server refuses", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "unknown_tool" }), { status: 400 }));
    await expect(allowToolForBot(BOT, "web_fetch")).rejects.toThrow("400");
  });
});
