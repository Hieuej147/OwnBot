/// <reference lib="es2024.promise" />

import { expect, test, vi } from "vitest";
import { createProviderTransactionGate, ProviderTransactionBusyError, providerTransactionSlots } from "./provider-transactions.ts";

test("uses half of each pool rounded down, with at least one provider transaction slot", () => {
  expect([1, 2, 3, 4, 10].map(providerTransactionSlots)).toEqual([1, 1, 1, 2, 5]);
});

test("limits both concurrent scopes and queued work for the same scope", async () => {
  vi.useFakeTimers();
  const gate = createProviderTransactionGate(2);
  const held = Promise.withResolvers<void>();
  const running = gate.run("first", () => held.promise, 1_000);
  const start = vi.fn(async () => {});
  try {
    const same = expect(gate.run("first", start, 1_000)).rejects.toBeInstanceOf(ProviderTransactionBusyError);
    const other = gate.run("second", () => held.promise, 1_000);
    const excess = expect(gate.run("third", start, 1_000)).rejects.toBeInstanceOf(ProviderTransactionBusyError);
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([same, excess]);
    expect(start).not.toHaveBeenCalled();

    const next = gate.run("first", start, 1_000);
    held.resolve();
    await Promise.all([other, next]);
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    held.resolve();
    await running;
    vi.useRealTimers();
  }
});
