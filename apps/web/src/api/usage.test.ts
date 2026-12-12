import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getUsage } from "./usage.ts";

const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ from: "2026-09-30", to: "2026-10-15", groupBy: "bot", timeZone: "UTC", totals: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: null, usageMissingCalls: 0, costUnknownCalls: 0 }, groups: [] })));

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ from: "2026-09-30", to: "2026-10-15", groupBy: "bot", timeZone: "UTC", totals: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: null, usageMissingCalls: 0, costUnknownCalls: 0 }, groups: [] })));
  vi.unstubAllGlobals();
});

describe("usage API client", () => {
  test("builds the range and groupBy query string", async () => {
    await getUsage({ from: "2026-09-30", to: "2026-10-15", groupBy: "bot" });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/usage?from=2026-09-30&to=2026-10-15&groupBy=bot");
  });

  test("requests usage for the selected provider", async () => {
    await getUsage({ from: "2026-09-30", to: "2026-10-15", groupBy: "bot", provider: "claude" });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/usage?from=2026-09-30&to=2026-10-15&groupBy=bot&provider=claude");
  });
});
