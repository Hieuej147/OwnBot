import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, test } from "vitest";
import { showInitialLoading } from "./initial-loading";

const firstLoad = { isPending: true };

test("shows the skeleton while the first result is pending", () => {
  expect(showInitialLoading(firstLoad)).toBe(true);
});

test("shows cached data as soon as it is available during a network request", () => {
  expect(showInitialLoading({ ...firstLoad, hasContent: true })).toBe(false);
});

test("keeps the skeleton off during refreshes and settled states", () => {
  expect(showInitialLoading({ ...firstLoad, refreshing: true })).toBe(false);
  expect(showInitialLoading({ isPending: false })).toBe(false);
});

test("shows the skeleton again while a failed first load is retried", async () => {
  const results = [Promise.reject(new Error("offline")), new Promise<string>(() => undefined)];
  const observer = new QueryObserver(new QueryClient(), { queryKey: ["list"], queryFn: () => results.shift()!, retry: false });
  const stop = observer.subscribe(() => undefined);
  try {
    await observer.refetch({ cancelRefetch: false });
    expect(observer.getCurrentResult().isError).toBe(true);
    expect(showInitialLoading(observer.getCurrentResult())).toBe(false);
    void observer.refetch();
    expect(showInitialLoading(observer.getCurrentResult())).toBe(true);
  } finally { stop(); }
});
