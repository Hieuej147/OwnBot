import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { RequestTimeoutError, withTimeout } from "./with-timeout";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

test("ignores a late result and lets a fresh request finish", async () => {
  const parent = new AbortController();
  let resolveLate!: (token: string) => void;
  const late = new Promise<string>((resolve) => { resolveLate = resolve; });
  const register = vi.fn();
  const operation = vi.fn((_signal: AbortSignal) => late);
  const first = withTimeout(operation, 30_000, parent.signal).then(register);
  const timedOut = expect(first).rejects.toBeInstanceOf(RequestTimeoutError);

  await vi.advanceTimersByTimeAsync(30_000);
  await timedOut;
  expect(operation.mock.lastCall?.[0].aborted).toBe(true);
  expect(parent.signal.aborted).toBe(false);
  expect(vi.getTimerCount()).toBe(0);

  await withTimeout(async () => "new token", 30_000, parent.signal).then(register);
  resolveLate("old token");
  await late;
  expect(register.mock.calls).toEqual([["new token"]]);
  expect(vi.getTimerCount()).toBe(0);
});

test("passes through the original error and clears the timer", async () => {
  const error = new Error("Network closed");
  await expect(withTimeout(async () => { throw error; }, 30_000, new AbortController().signal)).rejects.toBe(error);
  expect(vi.getTimerCount()).toBe(0);
});

test("cancels a pending wait when the foreground is aborted", async () => {
  const parent = new AbortController();
  const pending = withTimeout(() => new Promise<never>(() => {}), 30_000, parent.signal);
  await Promise.resolve();
  const reason = new Error("Went into the background");
  parent.abort(reason);

  await expect(pending).rejects.toBe(reason);
  expect(vi.getTimerCount()).toBe(0);
});
