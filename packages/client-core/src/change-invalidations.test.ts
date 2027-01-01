import { afterEach, expect, test, vi } from "vitest";
import { changeInvalidations, createInvalidationCoalescer } from "./change-invalidations.js";
import { queryKeys } from "./query-keys.js";
import { taskKeys } from "./tasks.js";

const id = "00000000-0000-4000-8000-000000000001";
const keys = { bots: ["mobile", "bots"], chats: ["mobile", "chats"], refreshBotsOnRead: true, refreshVaultRequests: true };
const position = { seq: 1, manualUnreadSeq: 0, unread: false };
const approvals = [queryKeys.approvalInbox, queryKeys.vaultRequests];
const cases = [
  [{ topic: "tasks" }, [taskKeys.all]],
  [{ topic: "bots" }, [keys.chats, keys.bots]],
  [{ topic: "channel", id }, [queryKeys.channels, queryKeys.channel(id), ...approvals]],
  [{ topic: "computer-activity", id }, []],
  [{ topic: "thread", id }, [queryKeys.routineCompletions, keys.chats, ...approvals]],
  [{ topic: "thread-read", id, position }, [keys.bots]],
  [{ topic: "channel-read", id, position: { seq: 1, readSeq: 1, unread: false } }, []],
  [{ topic: "ready" }, [queryKeys.routineCompletions, keys.bots, taskKeys.all, queryKeys.channels, ...approvals]],
  [{ topic: "safety", connected: true }, []],
  [{ topic: "safety", connected: false }, [keys.chats, keys.bots, taskKeys.all, ...approvals]],
  [{ topic: "chat-sync-fallback" }, [keys.bots, taskKeys.all, ...approvals]],
] satisfies [Parameters<typeof changeInvalidations>[0], readonly (readonly unknown[])[]][];

test.each(cases)("maps the %j change", (change, expected) => {
  expect(changeInvalidations(change, keys).map(({ queryKey }) => queryKey)).toEqual(expected);
});

afterEach(() => vi.useRealTimers());

test("five thread changes invalidate each key once and leave in-flight requests running", () => {
  vi.useFakeTimers();
  const invalidate = vi.fn();
  const coalescer = createInvalidationCoalescer(invalidate);
  const invalidations = changeInvalidations({ topic: "thread", id }, keys);
  for (let i = 0; i < 5; i++) coalescer.add(invalidations);
  vi.advanceTimersByTime(249);
  expect(invalidate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(invalidate.mock.calls).toEqual(invalidations.map((filters) => [{ ...filters, refetchType: "active" }, { cancelRefetch: false }]));
  coalescer.add(invalidations);
  coalescer.dispose();
  vi.advanceTimersByTime(250);
  expect(invalidate).toHaveBeenCalledTimes(invalidations.length);
});
