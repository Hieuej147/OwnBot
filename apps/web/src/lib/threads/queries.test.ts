import type { Query, UseQueryOptions } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
import { useChatHistory, type ThreadMessagesResponse } from "./queries";

const { useQuery } = vi.hoisted(() => ({ useQuery: vi.fn<(options: UseQueryOptions<ThreadMessagesResponse>) => void>() }));
vi.mock("@tanstack/react-query", () => ({ useQuery }));

const context = vi.hoisted(() => ({ ready: false, activeRun: undefined as string | undefined }));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useContext: () => context.ready,
  useState: () => [0.5],
  useSyncExternalStore: () => context.activeRun,
}));

test("history polls during an outage or when an active run has no live stream", () => {
  const threadId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const query = (activeRun: ThreadMessagesResponse["activeRun"]) =>
    ({ state: { data: { activeRun } } }) as Query<ThreadMessagesResponse>;
  const interval = () => {
    useChatHistory(threadId, true);
    const option = useQuery.mock.lastCall?.[0].refetchInterval;
    if (typeof option !== "function") throw new Error("Expected a dynamic history interval");
    return option;
  };
  expect(interval()(query(null))).toBe(60_000);
  context.ready = true;
  expect(interval()(query(null))).toBe(false);
  expect(interval()(query({ runId, startSeq: 1 }))).toBe(30_000);
  context.activeRun = runId;
  expect(interval()(query({ runId, startSeq: 1 }))).toBe(false);
});

test("history polling requires a thread", () => {
  useChatHistory(undefined, true);
  expect(useQuery.mock.lastCall?.[0].enabled).toBe(false);
});
