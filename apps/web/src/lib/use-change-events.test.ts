import { QueryClient } from "@tanstack/react-query";
import { queryKeys, taskKeys } from "@ownbot/client-core";
import { afterEach, expect, test, vi } from "vitest";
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

  expect(invalidate.mock.calls).toEqual([
    [{ queryKey: taskKeys.all }],
    [{ queryKey: queryKeys.bots }],
    [{ queryKey: ["computer-activity"] }],
    [{ queryKey: queryKeys.channel(channelId) }],
    [{ queryKey: ["computer-activity", botId] }],
  ]);
  close?.();
  expect(source.close).toHaveBeenCalledOnce();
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

test("every ready frame refreshes all mapped topics", () => {
  const { client, source, invalidate, close } = connect();
  const first = queryKeys.threadMessages(crypto.randomUUID());
  const secondId = crypto.randomUUID();
  const second = queryKeys.threadMessages(secondId);
  const earlier = queryKeys.earlierThreadMessages(secondId, 5);
  const botChats = queryKeys.botChats(crypto.randomUUID());
  const surface = queryKeys.threadSurface(secondId, crypto.randomUUID());
  for (let i = 0; i < 2; i++) {
    for (const key of [first, second, earlier, botChats, surface]) client.setQueryData(key, {});
    source.dispatchEvent(new Event("ready"));
    expect(invalidate.mock.calls).toEqual(expect.arrayContaining([
      [{ queryKey: queryKeys.bots }],
      [{ queryKey: queryKeys.channels }],
      [{ queryKey: queryKeys.computerActivities }],
      [{ queryKey: queryKeys.chatList }],
    ]));
    for (const key of [first, second, earlier, botChats]) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    expect(client.getQueryState(surface)?.isInvalidated).toBe(false);
    invalidate.mockClear();
  }
  close?.();
});

test("a thread event invalidates its histories and the chat list", () => {
  const { client, source, close } = connect();
  const threadId = crypto.randomUUID();
  const current = queryKeys.threadMessages(threadId);
  const earlier = queryKeys.earlierThreadMessages(threadId, 5);
  const other = queryKeys.threadMessages(crypto.randomUUID());
  const botChats = queryKeys.botChats(crypto.randomUUID());
  for (const key of [current, earlier, other, queryKeys.chatList, botChats, queryKeys.approvalInbox, queryKeys.routineCompletions]) client.setQueryData(key, {});

  source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic: "thread", id: threadId }) }));

  for (const key of [current, earlier, queryKeys.chatList, botChats, queryKeys.approvalInbox, queryKeys.routineCompletions]) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  expect(client.getQueryState(other)?.isInvalidated).toBe(false);
  close?.();
});

test("a read event updates the chat read position in place and reloads no content", () => {
  const { client, source, close } = connect();
  const threadId = crypto.randomUUID();
  const channelId = crypto.randomUUID();
  const current = queryKeys.threadMessages(threadId);
  client.setQueryData(current, { messages: [], headId: null, readPosition: { seq: 4, manualUnreadSeq: 0, unread: true } });
  const untouched = [queryKeys.approvalInbox, queryKeys.routineCompletions, queryKeys.channel(channelId), queryKeys.channels];
  for (const key of [queryKeys.chatList, queryKeys.chat(threadId), queryKeys.bots, ...untouched]) client.setQueryData(key, {});

  const position = { seq: 4, manualUnreadSeq: 0, unread: false };
  source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic: "thread-read", id: threadId, position }) }));
  source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic: "channel-read", id: channelId, position: { seq: 3, readSeq: 3, unread: false } }) }));

  expect(client.getQueryData(current)).toEqual({ messages: [], headId: null, readPosition: position });
  expect(client.getQueryState(current)?.isInvalidated).toBe(false);
  for (const key of [queryKeys.chatList, queryKeys.chat(threadId), queryKeys.bots]) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  for (const key of untouched) expect(client.getQueryState(key)?.isInvalidated).toBe(false);
  close?.();
});

test("an execution thread event refreshes the group whose open task runs there", () => {
  const { client, source, close } = connect();
  const threadId = crypto.randomUUID();
  const channelId = crypto.randomUUID();
  const otherChannelId = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  client.setQueryData(queryKeys.channelTask(channelId, taskId), { id: taskId, channelId, executionThreadId: threadId });
  client.setQueryData(queryKeys.channelWaiting(channelId), { items: [] });
  client.setQueryData(queryKeys.channelTask(otherChannelId, crypto.randomUUID()), { channelId: otherChannelId, executionThreadId: crypto.randomUUID() });
  client.setQueryData(queryKeys.channelWaiting(otherChannelId), { items: [] });

  source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic: "thread", id: threadId }) }));

  expect(client.getQueryState(queryKeys.channelTask(channelId, taskId))?.isInvalidated).toBe(true);
  expect(client.getQueryState(queryKeys.channelWaiting(channelId))?.isInvalidated).toBe(true);
  expect(client.getQueryState(queryKeys.channelWaiting(otherChannelId))?.isInvalidated).toBe(false);
  close?.();
});
