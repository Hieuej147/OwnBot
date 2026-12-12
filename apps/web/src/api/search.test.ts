import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { searchMessages } from "./search.ts";

const fetchMock = vi.fn(
  async (_input: RequestInfo | URL, _init?: RequestInit) =>
    new Response(JSON.stringify({ results: [], nextCursor: null }), { status: 200 }),
);

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ results: [], nextCursor: null })));
  vi.unstubAllGlobals();
});

describe("searchMessages", () => {
  test("sends the query as one encoded q parameter", async () => {
    await searchMessages("a&q=b chào #1");

    const url = String(fetchMock.mock.calls[0]?.[0]);
    const params = new URL(url, "http://localhost").searchParams;
    expect(url.startsWith("/api/search?")).toBe(true);
    expect(params.getAll("q")).toEqual(["a&q=b chào #1"]);
  });

  test("passes the abort signal to the request", async () => {
    const controller = new AbortController();
    await searchMessages("x", controller.signal);

    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  });

  test("returns the snippet segments untouched", async () => {
    const results = [
      {
        threadId: "t",
        botId: "b",
        threadTitle: null,
        messageId: "m",
        role: "user",
        createdAt: "2026-10-14T00:00:00.000Z",
        snippet: [
          { text: "a <b>", highlight: false },
          { text: "hit", highlight: true },
        ],
      },
    ];
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ results, nextCursor: null })));

    expect(await searchMessages("hit")).toEqual(results);
  });

  test("throws on a non-2xx status", async () => {
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 400 }));

    await expect(searchMessages("x")).rejects.toThrow("400");
  });
});
