/// <reference lib="es2024.promise" />

import { expect, test, vi } from "vitest";
import type { HostRequest } from "../api/host";
import { loadMessageSearch } from "./message-search";

test("a replaced search cannot publish a late response even if the transport ignores abort", async () => {
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  const request = vi.fn<HostRequest>().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const stale = new AbortController();
  const current = new AbortController();
  const complete = vi.fn();
  const fail = vi.fn();
  const older = loadMessageSearch(request, "old search", stale.signal, complete, fail);
  stale.abort();
  const newer = loadMessageSearch(request, "new & exact", current.signal, complete, fail);
  const result = { botId: "bot", threadId: "thread", threadTitle: "Example", messageId: "answer", role: "assistant",
    createdAt: "2026-12-19T00:00:00Z", snippet: [{ text: "result", highlight: true }] };
  second.resolve(Response.json({ results: [result], nextCursor: null }));
  await newer;
  first.resolve(Response.json({ results: [], nextCursor: null }));
  await older;
  expect(request.mock.calls[1]?.[0]).toBe("/api/search?q=new+%26+exact");
  expect(complete).toHaveBeenCalledExactlyOnceWith([result]);
  expect(fail).not.toHaveBeenCalled();
});

test("a cancelled foreground search ignores a late request failure", async () => {
  const gate = Promise.withResolvers<Response>();
  const controller = new AbortController();
  const fail = vi.fn();
  const search = loadMessageSearch(() => gate.promise, "sample", controller.signal, vi.fn(), fail);
  controller.abort();
  gate.reject(new TypeError("Host unavailable"));
  await search;
  expect(fail).not.toHaveBeenCalled();
});
