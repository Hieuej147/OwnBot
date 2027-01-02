import { InfiniteQueryObserver, QueryObserver, QueryClient } from "@tanstack/react-query";
import { queryKeys, taskKeys, type ChatPages } from "@ownbot/client-core";
import { afterEach, expect, test, vi } from "vitest";
import { configureApiClient, type FetchFn } from "../api/client";
import { listChats } from "../api/threads";
import { userComputersKey } from "./auth/user-computers";
import { refreshChatList, routineThreadsKey } from "./threads/chat-list-sync";
import { subscribeToChanges } from "./use-change-events";

class TestEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly CLOSED = 2;
  static current: TestEventSource;
  static opened = 0;
  readyState = 0;
  readonly close = vi.fn(() => { this.readyState = TestEventSource.CLOSED; });

  constructor(readonly url: string, readonly options: EventSourceInit) {
    super();
    TestEventSource.current = this;
    TestEventSource.opened += 1;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function connect(onReady?: (ready: boolean) => void) {
  vi.stubGlobal("EventSource", TestEventSource);
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const close = subscribeToChanges(client, onReady);
  const source = TestEventSource.current;
  return { client, invalidate, close, source };
}

test("the feed reports readiness after the server confirms the stream and clears it on disconnect", () => {
  const ready = vi.fn<(ready: boolean) => void>();
  const { source, close } = connect(ready);
  expect(ready).not.toHaveBeenCalled();
  source.dispatchEvent(new Event("open"));
  expect(ready).not.toHaveBeenCalled();
  source.dispatchEvent(new Event("ready"));
  source.dispatchEvent(new Event("error"));
  source.dispatchEvent(new Event("ready"));
  close?.();
  expect(ready.mock.calls).toEqual([[true], [false], [true], [false]]);
});

test("bot, channel and computer activity events invalidate the matching queries", () => {
  vi.useFakeTimers();
  const { source, invalidate, close } = connect();
  expect(source.url).toBe("/api/events");
  expect(source.options).toEqual({ withCredentials: true });

  const channelId = crypto.randomUUID();
  source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic: "bots" }) }));
  source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic: "channel", id: channelId }) }));
  const botId = crypto.randomUUID();
  source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic: "computer-activity", id: botId }) }));
  for (const data of ["invalid JSON", '{"topic":"channel","id":"invalid"}', '{"topic":"unknown"}']) {
    source.dispatchEvent(new MessageEvent("changed", { data }));
  }

  vi.advanceTimersByTime(250);
  for (const filters of [
    { queryKey: taskKeys.all },
    { queryKey: queryKeys.bots },
    { queryKey: queryKeys.channels, exact: true },
    { queryKey: queryKeys.channel(channelId) },
    { queryKey: queryKeys.approvalInbox },
    { queryKey: queryKeys.computerActivity(botId) },
  ]) expect(invalidate).toHaveBeenCalledWith({ ...filters, refetchType: "active" }, { cancelRefetch: false });
  close?.();
  expect(source.close).toHaveBeenCalledOnce();
});

test("settings hints and readiness invalidate the affected settings with active-only refetch", () => {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  const { source, invalidate, close } = connect();
  const topics = [
    ["invitations", queryKeys.hostInvitations], ["vault-requests", queryKeys.vaultRequests], ["user-computers", userComputersKey],
  ] as const;
  try {
    for (const [topic, queryKey] of topics) {
      invalidate.mockClear();
      source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic }) }));
      vi.advanceTimersByTime(250);
      expect(invalidate.mock.calls).toEqual([[{ queryKey, refetchType: "active" }, { cancelRefetch: false }]]);
    }
    invalidate.mockClear();
    source.dispatchEvent(new Event("ready"));
    vi.advanceTimersByTime(1);
    for (const [, queryKey] of topics) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey, refetchType: "active" }, { cancelRefetch: false });
    }
  } finally {
    close?.();
    random.mockRestore();
  }
});

test("an approval deadline refreshes the active bot list once and leaves an inactive list stale", async () => {
  vi.useFakeTimers();
  const { client, close } = connect();
  const queryKey = queryKeys.bots;
  const queryFn = vi.fn(async () => []);
  const deadline = () => [{ pendingApprovalsExpireAt: new Date(Date.now() + 1_000).toISOString() }];
  client.setQueryData(queryKey, deadline());
  const stop = new QueryObserver(client, { queryKey, queryFn, staleTime: Infinity }).subscribe(() => {});
  try {
    await vi.advanceTimersByTimeAsync(999);
    expect(queryFn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(queryFn).toHaveBeenCalledOnce();
    stop();
    client.setQueryData(queryKey, deadline());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(queryFn).toHaveBeenCalledOnce();
    expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true);
  } finally {
    stop();
    close?.();
    client.clear();
  }
});

test("a feed the browser gave up on (an HTTP error such as a proxy 502) is opened again, backing off", () => {
  vi.useFakeTimers();
  const ready = vi.fn<(ready: boolean) => void>();
  const { close } = connect(ready);
  const first = TestEventSource.current;
  const opened = TestEventSource.opened;

  // The browser retries a dropped connection itself while the source stays CONNECTING.
  first.dispatchEvent(new Event("error"));
  vi.advanceTimersByTime(30_000);
  expect(TestEventSource.opened).toBe(opened);

  first.readyState = TestEventSource.CLOSED;
  first.dispatchEvent(new Event("error"));
  vi.advanceTimersByTime(999);
  expect(TestEventSource.opened).toBe(opened);
  vi.advanceTimersByTime(1);
  expect(TestEventSource.opened).toBe(opened + 1);
  const second = TestEventSource.current;
  expect(second.url).toBe("/api/events");

  // It fails again: the wait doubles.
  second.readyState = TestEventSource.CLOSED;
  second.dispatchEvent(new Event("error"));
  vi.advanceTimersByTime(1_999);
  expect(TestEventSource.opened).toBe(opened + 1);
  vi.advanceTimersByTime(1);
  expect(TestEventSource.opened).toBe(opened + 2);

  // The new feed is the live one: its ready reports readiness, and a later close cancels a pending reopen.
  const third = TestEventSource.current;
  third.dispatchEvent(new Event("ready"));
  expect(ready).toHaveBeenLastCalledWith(true);
  third.readyState = TestEventSource.CLOSED;
  third.dispatchEvent(new Event("error"));
  close?.();
  vi.advanceTimersByTime(60_000);
  expect(TestEventSource.opened).toBe(opened + 2);
  expect(third.close).toHaveBeenCalled();
});

test("a feed that goes silent (a socket left half open by sleep or a network switch) is opened again", () => {
  vi.useFakeTimers();
  const ready = vi.fn<(ready: boolean) => void>();
  const { close } = connect(ready);
  const first = TestEventSource.current;
  const opened = TestEventSource.opened;
  first.dispatchEvent(new Event("ready"));

  // The server pings every 15 s: a live feed is kept.
  for (let i = 0; i < 4; i++) {
    vi.advanceTimersByTime(15_000);
    first.dispatchEvent(new MessageEvent("ping", { data: "" }));
  }
  expect(TestEventSource.opened).toBe(opened);

  // Three pings missed: the browser sees no error, so the feed is closed and opened anew.
  vi.advanceTimersByTime(45_000);
  expect(first.close).toHaveBeenCalled();
  expect(ready).toHaveBeenLastCalledWith(false);
  vi.advanceTimersByTime(1_000);
  expect(TestEventSource.opened).toBe(opened + 1);
  close?.();
});

test("each ready frame staggers resync and refreshes only observed histories", () => {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, "random").mockReturnValue(0.8);
  const { client, source, invalidate, close } = connect();
  const first = queryKeys.threadMessages(crypto.randomUUID());
  const second = queryKeys.threadMessages(crypto.randomUUID());
  const queryFn = vi.fn(async () => ({}));
  for (const key of [first, second]) client.setQueryData(key, {});
  const unsubscribe = new QueryObserver(client, { queryKey: first, queryFn, staleTime: Infinity }).subscribe(() => {});
  source.dispatchEvent(new Event("ready"));
  vi.advanceTimersByTime(3_999);
  expect(invalidate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(queryFn).toHaveBeenCalledOnce();
  expect(client.getQueryState(second)?.isInvalidated).toBe(false);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.bots, refetchType: "active" }, { cancelRefetch: false });
  unsubscribe();
  random.mockRestore();
  close?.();
});

test("a thread event invalidates its histories and related views", () => {
  const { client, source, close } = connect();
  vi.useFakeTimers();
  const threadId = crypto.randomUUID();
  const current = queryKeys.threadMessages(threadId);
  const earlier = queryKeys.earlierThreadMessages(threadId, 5);
  const other = queryKeys.threadMessages(crypto.randomUUID());
  const botChats = queryKeys.botChats(crypto.randomUUID());
  for (const key of [current, earlier, other, botChats, queryKeys.approvalInbox, queryKeys.routineCompletions]) client.setQueryData(key, {});

  source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic: "thread", id: threadId }) }));

  vi.advanceTimersByTime(250);
  for (const key of [current, earlier, botChats, queryKeys.approvalInbox, queryKeys.routineCompletions]) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  expect(client.getQueryState(other)?.isInvalidated).toBe(false);
  close?.();
});

test("a read event updates the chat read position in place and reloads no content", () => {
  vi.useFakeTimers();
  const { client, source, invalidate, close } = connect();
  const threadId = crypto.randomUUID();
  const channelId = crypto.randomUUID();
  const current = queryKeys.threadMessages(threadId);
  client.setQueryData(current, { messages: [], headId: null, readPosition: { seq: 4, manualUnreadSeq: 0, unread: true } });
  const untouched = [queryKeys.approvalInbox, queryKeys.routineCompletions, queryKeys.channel(channelId), queryKeys.channels];
  const botId = crypto.randomUUID();
  const thread = { id: threadId, botId, unread: true };
  const botChats = queryKeys.botChats(botId);
  client.setQueryData(queryKeys.chatList, { pages: [{ threads: [thread] }], pageParams: [undefined] });
  client.setQueryData(queryKeys.chat(threadId), thread);
  client.setQueryData(botChats, [thread]);
  client.setQueryData(queryKeys.bots, [{ id: botId, unreadChats: 2 }]);
  for (const key of untouched) client.setQueryData(key, {});

  const position = { seq: 4, manualUnreadSeq: 0, unread: false };
  source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic: "thread-read", id: threadId, position }) }));
  source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic: "channel-read", id: channelId, position: { seq: 3, readSeq: 3, unread: false } }) }));

  expect(client.getQueryData(current)).toEqual({ messages: [], headId: null, readPosition: position });
  expect(client.getQueryState(current)?.isInvalidated).toBe(false);
  expect(client.getQueryData(queryKeys.chatList)).toMatchObject({ pages: [{ threads: [{ unread: false }] }] });
  expect(client.getQueryData(queryKeys.chat(threadId))).toMatchObject({ unread: false });
  expect(client.getQueryData(botChats)).toMatchObject([{ unread: false }]);
  expect(client.getQueryData(queryKeys.bots)).toMatchObject([{ unreadChats: 1 }]);
  source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic: "thread-read", id: threadId, position }) }));
  expect(client.getQueryData(queryKeys.bots)).toMatchObject([{ unreadChats: 1 }]);
  vi.advanceTimersByTime(250);
  expect(invalidate).not.toHaveBeenCalled();
  for (const key of [queryKeys.chatList, queryKeys.chat(threadId), queryKeys.bots]) expect(client.getQueryState(key)?.isInvalidated).toBe(false);
  for (const key of untouched) expect(client.getQueryState(key)?.isInvalidated).toBe(false);
  close?.();
});

test("an execution thread event refreshes the group whose open task runs there", () => {
  const { client, source, close } = connect();
  vi.useFakeTimers();
  const threadId = crypto.randomUUID();
  const channelId = crypto.randomUUID();
  const otherChannelId = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  client.setQueryData(queryKeys.channelTask(channelId, taskId), { id: taskId, channelId, executionThreadId: threadId });
  client.setQueryData(queryKeys.channelWaiting(channelId), { items: [] });
  client.setQueryData(queryKeys.channelTask(otherChannelId, crypto.randomUUID()), { channelId: otherChannelId, executionThreadId: crypto.randomUUID() });
  client.setQueryData(queryKeys.channelWaiting(otherChannelId), { items: [] });

  source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic: "thread", id: threadId }) }));

  vi.advanceTimersByTime(250);
  expect(client.getQueryState(queryKeys.channelTask(channelId, taskId))?.isInvalidated).toBe(true);
  expect(client.getQueryState(queryKeys.channelWaiting(channelId))?.isInvalidated).toBe(true);
  expect(client.getQueryState(queryKeys.channelWaiting(otherChannelId))?.isInvalidated).toBe(false);
  close?.();
});

test("returning after more than a minute hidden refreshes only once", () => {
  vi.useFakeTimers();
  const page = new EventTarget();
  const window = new EventTarget();
  const document = Object.assign(page, { visibilityState: "visible" });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  const { invalidate, close } = connect();
  const visibility = (state: string) => {
    document.visibilityState = state;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  visibility("hidden");
  vi.advanceTimersByTime(30_000);
  visibility("visible");
  expect(invalidate).not.toHaveBeenCalled();
  visibility("hidden");
  vi.advanceTimersByTime(60_001);
  visibility("visible");
  expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.bots, refetchType: "active" }, { cancelRefetch: false });
  invalidate.mockClear();
  window.dispatchEvent(new Event("focus"));
  expect(invalidate).not.toHaveBeenCalled();
  close?.();
});

test.each([
  { topic: "thread", hasWatermark: true },
  { topic: "thread", hasWatermark: false },
  { topic: "ready", hasWatermark: true },
])("a $topic hint refreshes three loaded pages with a single request (watermark $hasWatermark)", async ({ topic, hasWatermark }) => {
  vi.useFakeTimers();
  const { client, source, close } = connect();
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  const threadId = crypto.randomUUID();
  const archiveId = crypto.randomUUID();
  const keepId = crypto.randomUUID();
  const botId = crypto.randomUUID();
  const date = new Date(Date.now() - 60_000).toISOString();
  const syncedAt = new Date().toISOString();
  const row = (id: string) => ({ id, botId, title: null, createdAt: date, updatedAt: date, archivedAt: null, unread: false });
  const changed = { ...row(threadId), title: "Changed", updatedAt: syncedAt };
  const threads = hasWatermark ? [changed, { ...row(archiveId), archivedAt: syncedAt }] : [changed];
  const request = vi.fn(async (_path: string | Request | URL) => Response.json({ threads, nextCursor: null, syncedAt }));
  const api = configureApiClient({ fetch: request });
  const key = queryKeys.chatList;
  client.setQueryData(key, { pages: [
    { threads: [row(archiveId)], nextCursor: archiveId, syncedAt: hasWatermark ? date : undefined },
    { threads: [row(keepId)], nextCursor: keepId },
    { threads: [row(threadId)], nextCursor: null },
  ], pageParams: [undefined, archiveId, keepId] });
  const observer = new InfiniteQueryObserver(client, {
    queryKey: key, queryFn: ({ pageParam }) => listChats(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined, staleTime: Infinity,
  });
  const unsubscribe = observer.subscribe(() => {});
  try {
    if (topic === "ready") source.dispatchEvent(new Event("ready"));
    else for (let i = 0; i < 5; i++) {
      source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic, id: threadId }) }));
    }
    await vi.advanceTimersByTimeAsync(topic === "ready" ? 2_500 : 250);
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]?.[0]).toBe(hasWatermark ? `/api/threads?changedSince=${encodeURIComponent(date)}` : "/api/threads");
    const result = observer.getCurrentResult().data;
    expect(result?.pages).toHaveLength(hasWatermark ? 3 : 1);
    expect(result?.pages.flatMap((page) => page.threads.map((thread) => thread.id))).toEqual(hasWatermark ? [threadId, keepId] : [threadId]);
    expect(result?.pages[0]).toMatchObject({ syncedAt, threads: [changed] });
  } finally {
    unsubscribe();
    close?.();
    configureApiClient(api);
    random.mockRestore();
  }
});

test("a repeated delta cursor reloads the first page and drops old cursors", async () => {
  vi.useFakeTimers();
  const { client, source, close } = connect();
  const since = new Date(Date.now() - 60_000).toISOString();
  const syncedAt = new Date().toISOString();
  const cursor = crypto.randomUUID();
  const request = vi.fn(async (path: string | Request | URL) =>
    Response.json({ threads: [], syncedAt, nextCursor: String(path).includes("changedSince=") ? cursor : null }));
  const api = configureApiClient({ fetch: request });
  const key = queryKeys.chatList;
  client.setQueryData(key, { pages: [{ threads: [], nextCursor: cursor, syncedAt: since },
    { threads: [], nextCursor: null }], pageParams: [undefined, cursor] });
  const observer = new InfiniteQueryObserver(client, {
    queryKey: key, queryFn: ({ pageParam }) => listChats(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined, staleTime: Infinity,
  });
  const unsubscribe = observer.subscribe(() => {});
  try {
    source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic: "thread", id: crypto.randomUUID() }) }));
    await vi.advanceTimersByTimeAsync(250);
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      `/api/threads?changedSince=${encodeURIComponent(since)}`,
      `/api/threads?cursor=${cursor}&changedSince=${encodeURIComponent(since)}`, "/api/threads",
    ]);
    expect(observer.getCurrentResult().data).toEqual({
      pages: [{ threads: [], syncedAt, nextCursor: null }], pageParams: [undefined],
    });
  } finally {
    unsubscribe();
    close?.();
    configureApiClient(api);
  }
});

test("removals across delta pages clear the sidebar, per-bot lists and open chat lookup", async () => {
  const client = new QueryClient();
  const since = new Date(Date.now() - 60_000).toISOString();
  const syncedAt = new Date().toISOString();
  const botId = crypto.randomUUID();
  const row = () => ({ id: crypto.randomUUID(), botId, title: null, archivedAt: null, unread: false,
    createdAt: since, updatedAt: since });
  const first = row();
  const second = row();
  const kept = row();
  const chats = queryKeys.chatList;
  const byBot = queryKeys.botChats(botId);
  const routineChats = [...routineThreadsKey, botId];
  const open = queryKeys.chat(second.id);
  client.setQueryData<ChatPages>(chats, {
    pages: [{ threads: [first], nextCursor: first.id, syncedAt: since }, { threads: [second, kept], nextCursor: null }],
    pageParams: [undefined, first.id],
  });
  client.setQueryData(byBot, [first, second, kept]);
  client.setQueryData(routineChats, [second]);
  client.setQueryData(open, second);
  const request = vi.fn<FetchFn>()
    .mockResolvedValueOnce(Response.json({ threads: [], removed: [first.id], nextCursor: first.id, syncedAt }))
    .mockResolvedValueOnce(Response.json({ threads: [], removed: [second.id], nextCursor: null, syncedAt }));
  const api = configureApiClient({ fetch: request });
  try {
    await refreshChatList(client);
    expect(request).toHaveBeenCalledTimes(2);
    expect(client.getQueryData<ChatPages>(chats)?.pages.map(({ threads }) => threads)).toEqual([[], [kept]]);
    expect(client.getQueryData(byBot)).toEqual([kept]);
    expect(client.getQueryData(routineChats)).toEqual([]);
    expect(client.getQueryData(open)).toBeNull();
  } finally {
    configureApiClient(api);
    client.clear();
  }
});
