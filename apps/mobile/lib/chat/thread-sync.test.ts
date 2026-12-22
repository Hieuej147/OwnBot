import { expect, test, vi } from "vitest";
import { startThreadSync } from "./thread-sync";

test("coalesces change hints during a run and stops after abort", async () => {
  vi.useFakeTimers();
  const scope = new AbortController();
  try {
    let busy = false;
    const load = vi.fn(async () => {});
    const sync = startThreadSync({ signal: scope.signal, busy: () => busy, load, onLoadError: vi.fn() });
    sync.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledOnce();
    busy = true;
    sync.changed();
    sync.changed();
    sync.refresh();
    expect(load).toHaveBeenCalledOnce();
    busy = false;
    sync.settled(true);
    expect(load).toHaveBeenCalledTimes(2);
    scope.abort();
    sync.changed();
    expect(load).toHaveBeenCalledTimes(2);
  } finally { scope.abort(); vi.useRealTimers(); }
});

test("a change hint bypasses a pending retry and abort cancels the next attempt", async () => {
  vi.useFakeTimers();
  const scope = new AbortController();
  try {
    let online = false;
    const load = vi.fn(async () => { if (!online) throw new Error("Network closed"); });
    const onLoadError = vi.fn();
    const sync = startThreadSync({ signal: scope.signal, busy: () => false, load, onLoadError });
    sync.refresh();
    await vi.advanceTimersByTimeAsync(999);
    expect(load).toHaveBeenCalledOnce();
    expect(onLoadError).toHaveBeenCalledOnce();
    online = true;
    sync.changed();
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(0);
    sync.settled(false);
    expect(vi.getTimerCount()).toBe(1);
    scope.abort();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(2);
  } finally { scope.abort(); vi.useRealTimers(); }
});

test("can inspect a waiting reply during the run and defer a failed inspection until it settles", async () => {
  const scope = new AbortController();
  let busy = true;
  let reject!: (error: Error) => void;
  const inspection = new Promise<void>((_resolve, failure) => { reject = failure; });
  let reloaded!: () => void;
  const settled = new Promise<void>((resolve) => { reloaded = resolve; });
  const load = vi.fn().mockReturnValueOnce(inspection).mockImplementation(async () => { reloaded(); });
  const onLoadError = vi.fn();
  const sync = startThreadSync({ signal: scope.signal, busy: () => busy, inspectWhileBusy: true, load, onLoadError });
  sync.refresh();
  expect(load).not.toHaveBeenCalled();
  sync.changed();
  expect(load).toHaveBeenCalledOnce();
  reject(new Error("Temporary connection failure"));
  await inspection.catch(() => undefined);
  busy = false;
  sync.settled(true);
  await settled;
  expect(load).toHaveBeenCalledTimes(2);
  expect(onLoadError).not.toHaveBeenCalled();
  scope.abort();
});
