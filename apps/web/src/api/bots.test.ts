import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { archiveBot, createBot, updateBotAppearance, updateBotRoster } from "./bots.ts";

const BOT = "11111111-2222-4333-8444-555555555555";

const fetchMock = vi.fn(
  async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ bot: { id: BOT, name: "N", description: "", instructions: "", color: "#123456", avatar: null, modelId: null, thinkingLevel: null, reasoningDisplay: "on", runtime: { kind: "cli", provider: null }, pinned: false, position: 0, memoryLimit: 64, memoryReviewInterval: 20, archivedAt: null, createdAt: "2026-11-11T00:00:00.000Z", updatedAt: "2026-11-11T00:00:00.000Z" } })),
);

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockClear();
  vi.unstubAllGlobals();
});

describe("bots API client", () => {
  test("updateBotAppearance PATCHes only the colour for a colour pick", async () => {
    await updateBotAppearance(BOT, { color: "#2563eb" });

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`/api/bots/${BOT}`);
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ color: "#2563eb" });
  });

  test("updateBotAppearance sends colour and avatar in one request", async () => {
    const avatar = { seed: "5f2c1a", shape: "clover", face: "ovals", accessory: "sprout" } as const;
    await updateBotAppearance(BOT, { color: "#e8604c", avatar });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ color: "#e8604c", avatar });
  });

  test("updateBotAppearance rejects when the server refuses", async () => {
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 400 }));
    await expect(updateBotAppearance(BOT, { color: "#2563eb" })).rejects.toThrow("400");
  });

  test("createBot posts the colour and avatar with the bot", async () => {
    const avatar = { seed: "123abc", shape: "clover", face: "ovals", accessory: "none" } as const;
    await createBot({ name: "N", description: "", instructions: "", modelId: null, runtime: { kind: "cli", provider: null }, color: "#e8604c", avatar });

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("/api/bots");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toMatchObject({ name: "N", color: "#e8604c", avatar });
  });
});

test("roster updates parse the contract and archive accepts a bodyless response", async () => {
  await updateBotRoster(BOT, { pinned: true, position: 3 });
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ pinned: true, position: 3 });
  fetchMock.mockResolvedValueOnce(new Response("{}"));
  await expect(updateBotRoster(BOT, { pinned: true })).rejects.toThrow();
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await archiveBot(BOT);
  expect(fetchMock.mock.calls.at(-1)?.[1]?.method).toBe("DELETE");
});
