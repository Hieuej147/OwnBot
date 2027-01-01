import { QueryClient } from "@tanstack/react-query";
import type { ThreadRecord } from "@ownbot/contracts";
import { expect, test, vi } from "vitest";
import { createChangeFeed } from "../api/changes";
import type { HostRequest } from "../api/host";
import { createSavedChats } from "../saved/saved-chats";
import { CATCHUP_HISTORIES, catchUpChats, copyChangedHistories, mergeChatPages, startChatCatchup } from "./chat-catchup";
import { mobileChatsKey } from "./inbox";

const since = "2026-12-22T12:00:00.123456Z";
const next = "2026-12-22T12:01:00.123456Z";
const now = Date.parse(next);
const thread = (id: number, archivedAt: string | null = null): ThreadRecord => ({
  id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
  botId: "11111111-1111-4111-8111-111111111111",
  title: null, createdAt: since, updatedAt: next, archivedAt, unread: false,
});

test("ready after resume uses the retained server watermark", async () => {
  const client = new QueryClient();
  const changes = createChangeFeed();
  const first = new AbortController();
  const resumed = new AbortController();
  const stamp = new Date().toISOString();
  const paths: string[] = [];
  const read = vi.fn<HostRequest>(async (path) => {
    paths.push(path);
    return Response.json({ threads: [], nextCursor: null, syncedAt: stamp });
  });
  const saved = createSavedChats({
    list: () => [], read: async () => "", write: async () => {}, rename: () => {}, remove: () => {},
  }, new AbortController().signal);
  try {
    startChatCatchup(client, saved, changes, read, first.signal);
    await vi.waitFor(() => expect(client.getQueryData(mobileChatsKey)).toBeDefined());
    first.abort();
    startChatCatchup(client, saved, changes, read, resumed.signal);
    changes.publish({ topic: "ready" });
    await vi.waitFor(() => expect(paths).toEqual(["/api/threads", `/api/threads?changedSince=${encodeURIComponent(stamp)}`]));
    expect(read.mock.calls[1]?.[1]?.signal).toBe(resumed.signal);
  } finally {
    first.abort();
    resumed.abort();
    client.clear();
  }
});

test("uses the same lower bound on every delta page and merges upserts and archives", async () => {
  const changed = { ...thread(1), title: "Updated title" };
  const archived = thread(2, next);
  const unchanged = thread(3);
  const added = thread(4);
  const clientSignal = new AbortController().signal;
  const request = vi.fn<HostRequest>()
    .mockResolvedValueOnce(Response.json({ threads: [added], nextCursor: added.id, syncedAt: next }))
    .mockResolvedValueOnce(Response.json({ threads: [changed, archived], nextCursor: null, syncedAt: "2026-12-22T12:02:00Z" }));
  const apply = vi.fn(async (rows: ReadonlyMap<string, ThreadRecord>, syncedAt: string) => {
    const old = {
      pages: [{ threads: [changed, archived, unchanged], nextCursor: unchanged.id }], pageParams: [undefined],
    };
    expect(mergeChatPages(old, rows, syncedAt).pages[0]).toEqual({
      threads: [added, changed, unchanged], syncedAt: next, nextCursor: unchanged.id,
    });
  });
  const fallback = vi.fn(async () => {});
  await catchUpChats(request, clientSignal, since, apply, fallback, now);
  expect(request.mock.calls).toEqual([
    [`/api/threads?changedSince=${encodeURIComponent(since)}`, { signal: clientSignal }],
    [`/api/threads?cursor=${added.id}&changedSince=${encodeURIComponent(since)}`, { signal: clientSignal }],
  ]);
  expect(apply).toHaveBeenCalledOnce();
  expect(fallback).not.toHaveBeenCalled();
});

test.each([undefined, "2026-12-21T11:00:00Z", "invalid"])("falls back without a usable watermark (%s)", async (watermark) => {
  const request = vi.fn<HostRequest>();
  const apply = vi.fn(async () => {});
  const fallback = vi.fn(async () => {});
  await catchUpChats(request, new AbortController().signal, watermark, apply, fallback, now);
  expect(request).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
  expect(fallback).toHaveBeenCalledOnce();
});

test.each([400, 500, 200])("falls back when the delta fails or its server watermark is missing (%s)", async (status) => {
  const request = vi.fn<HostRequest>(async () => Response.json({ threads: [], nextCursor: null }, { status }));
  const apply = vi.fn(async () => {});
  const fallback = vi.fn(async () => {});
  await catchUpChats(request, new AbortController().signal, since, apply, fallback, now);
  expect(apply).not.toHaveBeenCalled();
  expect(fallback).toHaveBeenCalledOnce();
});

test("abort discards an in-flight delta without a full refresh", async () => {
  const foreground = new AbortController();
  const request = vi.fn<HostRequest>(async () => {
    foreground.abort();
    return Response.json({ threads: [thread(1)], nextCursor: null, syncedAt: next });
  });
  const apply = vi.fn(async () => {});
  const fallback = vi.fn(async () => {});
  await catchUpChats(request, foreground.signal, since, apply, fallback, now);
  expect(apply).not.toHaveBeenCalled();
  expect(fallback).not.toHaveBeenCalled();
});

test("copies the most recently changed saved chats first, a few at a time", async () => {
  const rows = new Map(Array.from({ length: CATCHUP_HISTORIES + 5 }, (_, index) => {
    const row = { ...thread(index + 1), updatedAt: new Date(now - index * 1000).toISOString() };
    return [row.id, row] as const;
  }));
  const archived = { ...thread(99, next) };
  rows.set(archived.id, archived);
  const local = new Set([...rows.keys()]);
  let running = 0;
  let most = 0;
  const copied: string[] = [];
  await copyChangedHistories(rows, local, new AbortController().signal, async (row) => {
    running += 1;
    most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, 1));
    copied.push(row.id);
    running -= 1;
  });
  expect(most).toBe(3);
  expect(copied.sort()).toEqual([...rows.values()].slice(0, CATCHUP_HISTORIES).map((row) => row.id).sort());
});
