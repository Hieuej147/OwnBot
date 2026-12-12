/// <reference lib="es2024.promise" />

import { expect, test, vi } from "vitest";
import { watchHostChanges } from "../api/changes";
import { startThreadSync } from "./thread-sync";

test("coalesces change hints during a run, polls once per minute, and stops in the background", async () => {
  vi.useFakeTimers();
  const scope = new AbortController();
  try {
    let busy = false;
    let changed!: () => void;
    const load = vi.fn(async () => {});
    const feed = Promise.withResolvers<void>();
    const watch = vi.fn((notify: () => void) => { changed = notify; return feed.promise; });
    const sync = startThreadSync({ signal: scope.signal, busy: () => busy, load, watch, onLoadError: vi.fn() });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);
    busy = true;
    changed();
    changed();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(2);
    busy = false;
    sync.settled(true);
    expect(load).toHaveBeenCalledTimes(3);

    scope.abort();
    feed.resolve();
    changed();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(load).toHaveBeenCalledTimes(3);
    expect(watch).toHaveBeenCalledOnce();
  } finally {
    scope.abort();
    vi.useRealTimers();
  }
});

test("publishes ready and typed changes through the shared feed", async () => {
  const selected = "00000000-0000-4000-8000-000000000001";
  const payload = `event: ready\r\ndata:\r\n\r\nevent: changed\ndata: {"topic":"bots"}\n\n` +
    `event: changed\ndata: {"topic":"thread","id":"00000000-0000-4000-8000-000000000002"}\n\n` +
    `event: changed\ndata: invalid\n\nevent: changed\ndata: {"topic":"thread",\n` +
    `data: "id":"${selected}"}\n\nevent: ping\ndata:\n\n`;
  const request = vi.fn(async () => new Response(payload, { headers: { "content-type": "text/event-stream" } }));
  const scope = new AbortController();
  const refresh = vi.fn();
  await watchHostChanges(request, scope.signal, refresh);
  expect(refresh.mock.calls).toEqual([[], [{ topic: "bots" }],
    [{ topic: "thread", id: "00000000-0000-4000-8000-000000000002" }], [{ topic: "thread", id: selected }]]);
  expect(request).toHaveBeenCalledExactlyOnceWith("/api/events", { headers: { Accept: "text/event-stream" }, signal: scope.signal });
});

test("reloads at once when the host answers again after failed loads", async () => {
  vi.useFakeTimers();
  const scope = new AbortController();
  try {
    let online = false;
    let changed!: () => void;
    const load = vi.fn(async () => { if (!online) throw new Error("Network closed"); });
    const watch = vi.fn((notify: () => void) => { changed = notify; return new Promise<void>(() => {}); });
    startThreadSync({ signal: scope.signal, busy: () => false, load, watch, onLoadError: vi.fn() });
    await vi.advanceTimersByTimeAsync(1_000 + 2_000 + 4_000 + 8_000);
    const failed = load.mock.calls.length;
    online = true;
    changed();
    expect(load).toHaveBeenCalledTimes(failed + 1);
    await vi.advanceTimersByTimeAsync(0);

    online = false;
    changed();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(load).toHaveBeenCalledTimes(failed + 3);
  } finally {
    scope.abort();
    vi.useRealTimers();
  }
});

test("retries a dropped run and a dropped change feed only in the foreground", async () => {
  vi.useFakeTimers();
  const scope = new AbortController();
  try {
    const load = vi.fn(async () => {});
    const watch = vi.fn(async () => { throw new Error("Network closed"); });
    const sync = startThreadSync({ signal: scope.signal, busy: () => false, load, watch, onLoadError: vi.fn() });
    sync.settled(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(load).toHaveBeenCalledTimes(1);
    expect(watch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);
    expect(watch).toHaveBeenCalledTimes(2);
    scope.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(2);
    expect(watch).toHaveBeenCalledTimes(2);
  } finally {
    scope.abort();
    vi.useRealTimers();
  }
});
