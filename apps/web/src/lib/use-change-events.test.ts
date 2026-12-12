import { QueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import { afterEach, expect, test, vi } from "vitest";
import { subscribeToChanges } from "./use-change-events";

class TestEventSource extends EventTarget {
  static current: TestEventSource;
  readonly close = vi.fn();

  constructor(readonly url: string, readonly options: EventSourceInit) {
    super();
    TestEventSource.current = this;
  }
}

afterEach(() => vi.unstubAllGlobals());

function connect() {
  vi.stubGlobal("EventSource", TestEventSource);
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const close = subscribeToChanges(client);
  const source = TestEventSource.current;
  return { client, invalidate, close, source };
}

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
    [{ queryKey: queryKeys.bots }],
    [{ queryKey: ["computer-activity"] }],
    [{ queryKey: queryKeys.channel(channelId) }],
    [{ queryKey: ["computer-activity", botId] }],
  ]);
  close?.();
  expect(source.close).toHaveBeenCalledOnce();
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
  for (const key of [current, earlier, other, queryKeys.chatList, botChats]) client.setQueryData(key, {});

  source.dispatchEvent(new MessageEvent("changed", { data: JSON.stringify({ topic: "thread", id: threadId }) }));

  for (const key of [current, earlier, queryKeys.chatList, botChats]) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  expect(client.getQueryState(other)?.isInvalidated).toBe(false);
  close?.();
});
