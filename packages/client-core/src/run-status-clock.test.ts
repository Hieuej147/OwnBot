import { afterEach, expect, test, vi } from "vitest";
import { activeRunStartedAt, createRunElapsed, createRunStatusClock } from "./run-status-clock.ts";

afterEach(() => { vi.useRealTimers(); });

test("a chat switched away and back keeps counting from its run's server start", () => {
  vi.useFakeTimers({ now: 100_000 });
  const clock = createRunStatusClock();
  clock.update(true, "first", "", 40_000);
  expect(clock.getSnapshot().startedAt).toBe(40_000);
  clock.update(true, "second", "", 90_000);
  expect(clock.getSnapshot().startedAt).toBe(90_000);
  vi.advanceTimersByTime(5_000);
  clock.update(true, "first", "", 40_000);
  expect(createRunElapsed(clock.getSnapshot().startedAt!).getSnapshot()).toBe("65s");
});

test("a run the history does not know yet counts from now, then adopts its server start", () => {
  vi.useFakeTimers({ now: 10_000 });
  const clock = createRunStatusClock();
  clock.update(true, "thread", "");
  expect(clock.getSnapshot().startedAt).toBe(10_000);
  vi.advanceTimersByTime(2_000);
  clock.update(true, "thread", "", 9_500);
  expect(clock.getSnapshot().startedAt).toBe(9_500);
  clock.update(true, "thread", "Hello", 9_500);
  expect(clock.getSnapshot()).toMatchObject({ startedAt: 9_500, streaming: true });
});

test("a server start ahead of this device's clock starts at zero, not below", () => {
  vi.useFakeTimers({ now: 50_000 });
  const clock = createRunStatusClock();
  clock.update(true, "thread", "", 53_000);
  expect(clock.getSnapshot().startedAt).toBe(50_000);
  expect(createRunElapsed(clock.getSnapshot().startedAt!).getSnapshot()).toBe("0s");
});

test("the history's start applies only to the run the chat is showing", () => {
  const activeRun = { runId: "run-1", startSeq: 4, startedAt: "2026-12-31T10:00:00.000Z" };
  expect(activeRunStartedAt(activeRun, "run-1")).toBe(Date.parse("2026-12-31T10:00:00.000Z"));
  expect(activeRunStartedAt(activeRun, undefined)).toBe(Date.parse("2026-12-31T10:00:00.000Z"));
  expect(activeRunStartedAt(activeRun, "run-2")).toBeUndefined();
  expect(activeRunStartedAt({ runId: "run-1", startSeq: 4 }, "run-1")).toBeUndefined();
  expect(activeRunStartedAt(null, "run-1")).toBeUndefined();
});
