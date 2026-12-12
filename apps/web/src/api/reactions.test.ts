import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { addReaction, removeReaction } from "./reactions.ts";

const THREAD = "11111111-2222-4333-8444-555555555555";
const HEART = "❤️";

const fetchMock = vi.fn(
  async (_input: RequestInfo | URL, _init?: RequestInit) =>
    new Response(JSON.stringify({ reactions: [] })),
);

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ reactions: [] })));
  vi.unstubAllGlobals();
});

describe("reactions API client", () => {
  test("addReaction POSTs the emoji as a JSON body", async () => {
    await addReaction(THREAD, "msg-1", HEART);

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`/api/threads/${THREAD}/messages/msg-1/reactions`);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ emoji: HEART });
  });

  test("removeReaction puts the whole emoji, U+FE0F included, on the path", async () => {
    await removeReaction(THREAD, "msg-1", HEART);

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`/api/threads/${THREAD}/messages/msg-1/reactions/%E2%9D%A4%EF%B8%8F`);
    expect(decodeURIComponent(String(url).split("/").pop() ?? "")).toBe(HEART);
    expect(init?.method).toBe("DELETE");
    expect(init?.body).toBeUndefined();
  });

  test("a client-chosen message id cannot change the path", async () => {
    await addReaction(THREAD, "a/b?c#d", "\u{1F44D}");

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `/api/threads/${THREAD}/messages/a%2Fb%3Fc%23d/reactions`,
    );
  });

  test("both calls return the reactions the server answers with", async () => {
    const reactions = [{ emoji: "\u{1F44D}", count: 2, reacted: true }];
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ reactions })));

    expect(await addReaction(THREAD, "m", "\u{1F44D}")).toEqual(reactions);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ reactions })));
    expect(await removeReaction(THREAD, "m", "\u{1F44D}")).toEqual(reactions);
  });

  test.each([
    ["add", () => addReaction(THREAD, "m", "\u{1F44D}")],
    ["remove", () => removeReaction(THREAD, "m", "\u{1F44D}")],
  ])("%s throws on a non-2xx status", async (_name, call) => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 409 }));

    await expect(call()).rejects.toThrow("409");
  });

});
