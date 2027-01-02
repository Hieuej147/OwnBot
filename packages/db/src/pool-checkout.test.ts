/// <reference lib="es2024.promise" />

import { expect, test, vi } from "vitest";
import { createPoolCheckout, PoolCheckoutTimeoutError } from "./pool-checkout.ts";

test("checkout expires queued operations without running them and keeps the slot usable", async () => {
  vi.useFakeTimers();
  const checkout = createPoolCheckout(1, 500, vi.fn());
  const held = Promise.withResolvers<void>();
  const running = checkout.run(() => held.promise);
  try {
    const query = vi.fn(async () => "result");
    const refused = expect(checkout.run(query)).rejects.toBeInstanceOf(PoolCheckoutTimeoutError);
    await vi.advanceTimersByTimeAsync(500);
    await refused;
    expect(query).not.toHaveBeenCalled();
    const next = checkout.run(query);
    held.resolve();
    await expect(next).resolves.toBe("result");
    expect(query).toHaveBeenCalledTimes(1);
  } finally {
    held.resolve();
    checkout.close();
    await running;
    vi.useRealTimers();
  }
});

test("reports slow checkouts with counts and rate limits sustained saturation", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  const warn = vi.fn();
  const checkout = createPoolCheckout(1, 60_000, warn);
  const held = Promise.withResolvers<void>();
  const running = checkout.run(() => held.promise);
  const queued = checkout.run(async () => {});
  try {
    await vi.advanceTimersByTimeAsync(9_999);
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(warn.mock.calls).toEqual([[{ max: 1, active: 1, waiting: 1 }]]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(warn).toHaveBeenCalledTimes(2);
    held.resolve();
    await queued;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {
    held.resolve();
    await Promise.all([running, queued]);
    checkout.close();
    vi.useRealTimers();
  }
});
