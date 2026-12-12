import type { Query, UseQueryOptions } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
import { useChatHistory, type ThreadMessagesResponse } from "./queries";

const { useQuery } = vi.hoisted(() => ({ useQuery: vi.fn<(options: UseQueryOptions<ThreadMessagesResponse>) => void>() }));
vi.mock("@tanstack/react-query", () => ({ useQuery }));

test("history polls every 30 seconds during an active run and every 60 seconds otherwise", () => {
  useChatHistory(crypto.randomUUID(), true);
  const interval = useQuery.mock.lastCall?.[0].refetchInterval;
  expect(interval).toBeTypeOf("function");
  if (typeof interval !== "function") return;
  const query = (data?: Pick<ThreadMessagesResponse, "activeRun">) => ({ state: { data } }) as Query<ThreadMessagesResponse>;

  expect(interval(query({ activeRun: { runId: crypto.randomUUID(), startSeq: 1 } }))).toBe(30_000);
  expect(interval(query({ activeRun: null }))).toBe(60_000);
  expect(interval(query())).toBe(60_000);
});

test("history polling remains opt-in and requires a thread", () => {
  useChatHistory(crypto.randomUUID());
  expect(useQuery.mock.lastCall?.[0]).toMatchObject({ enabled: true, refetchInterval: false });
  useChatHistory(undefined, true);
  expect(useQuery.mock.lastCall?.[0].enabled).toBe(false);
});
