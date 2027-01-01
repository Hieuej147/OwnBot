import { afterEach, expect, test, vi } from "vitest";
import { createBotApprovalRefresh } from "./bot-approval-expiry.js";

afterEach(() => vi.useRealTimers());

test("uses one timer for the earliest future deadline and replaces it on roster changes", () => {
  vi.useFakeTimers();
  const now = Date.now();
  const deadline = (ms: number) => ({ pendingApprovalsExpireAt: new Date(now + ms).toISOString() });
  const refresh = vi.fn();
  const clock = createBotApprovalRefresh(refresh);
  clock.update([deadline(-1), deadline(0), {}, deadline(3_000), deadline(1_000)]);
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(999);
  expect(refresh).not.toHaveBeenCalled();
  clock.update([deadline(2_000), deadline(3_000)]);
  vi.advanceTimersByTime(1_000);
  expect(refresh).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(refresh).toHaveBeenCalledOnce();
  clock.dispose();
  vi.advanceTimersByTime(1_000);
  expect(refresh).toHaveBeenCalledOnce();
});

test("waits for far-off deadlines without overflowing the timer", () => {
  vi.useFakeTimers();
  const refresh = vi.fn();
  const clock = createBotApprovalRefresh(refresh);
  const maxTimeout = 2_147_483_647;
  clock.update([{ pendingApprovalsExpireAt: new Date(Date.now() + maxTimeout + 1_000).toISOString() }]);
  vi.advanceTimersByTime(maxTimeout);
  expect(refresh).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1_000);
  expect(refresh).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
