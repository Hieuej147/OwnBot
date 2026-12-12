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
  return { invalidate, close, source };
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
  const { source, invalidate, close } = connect();
  for (let i = 0; i < 2; i++) {
    source.dispatchEvent(new Event("ready"));
    expect(invalidate.mock.calls).toEqual([
      [{ queryKey: queryKeys.bots }],
      [{ queryKey: queryKeys.channels }],
      [{ queryKey: ["computer-activity"] }],
    ]);
    invalidate.mockClear();
  }
  close?.();
});
