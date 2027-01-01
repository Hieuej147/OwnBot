import { queryKeys, taskKeys } from "@ownbot/client-core";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
import { mobileBotsKey, mobileChatsKey } from "../inbox/inbox";
import { changeInvalidations, subscribeToBotApprovalExpiry } from "./change-invalidations";

const keys = (change: Parameters<typeof changeInvalidations>[0]) => changeInvalidations(change).map(({ queryKey }) => queryKey);
const thread = "00000000-0000-4000-8000-000000000001";
const settings = [queryKeys.hostInvitations, queryKeys.vaultRequests];

test("command output and plan updates do not refetch approvals or vault requests", () => {
  expect(keys({ topic: "computer-activity", id: thread })).toEqual([]);
  expect(keys({ topic: "tasks" })).toEqual([taskKeys.all]);
});

test("chat and group hints still refresh approvals and leave chat lists to delta catch-up", () => {
  expect(keys({ topic: "thread", id: thread })).toEqual([queryKeys.routineCompletions, queryKeys.approvalInbox]);
  expect(keys({ topic: "channel", id: thread })).toEqual([queryKeys.channels, queryKeys.channel(thread), queryKeys.approvalInbox]);
  expect(keys({ topic: "bots" })).toEqual([mobileBotsKey]);
});

test("settings hints target their mobile queries, and ready refreshes both", () => {
  expect(keys({ topic: "invitations" })).toEqual([queryKeys.hostInvitations]);
  expect(keys({ topic: "vault-requests" })).toEqual([queryKeys.vaultRequests]);
  expect(keys({ topic: "user-computers" })).toEqual([]);
  expect(keys({ topic: "ready" })).toEqual(expect.arrayContaining(settings));
});

test("a new change feed reads the bots again: their counts may have moved, and a failed read while the host was away clears", () => {
  expect(keys({ topic: "ready" })).toEqual(expect.arrayContaining([mobileBotsKey]));
  // Chat catch-up merges the chat list itself on ready.
  expect(keys({ topic: "ready" })).not.toEqual(expect.arrayContaining([mobileChatsKey]));
});

test("the safety tick refreshes lists only while the change feed is down", () => {
  expect(keys({ topic: "safety", connected: true })).toEqual([]);
  expect(keys({ topic: "safety", connected: false })).toEqual([mobileBotsKey, taskKeys.all, queryKeys.approvalInbox, ...settings]);
});

test("a read change refetches only the bot unread counts, never chat, group or approval content", () => {
  expect(changeInvalidations({ topic: "thread-read", id: thread, position: { seq: 3, manualUnreadSeq: 0, unread: false } }))
    .toEqual([{ queryKey: mobileBotsKey }]);
  expect(keys({ topic: "channel-read", id: thread, position: { seq: 3, readSeq: 3, unread: false } })).toEqual([]);
});

test("approval deadlines refetch an active bot query and stop when the session goes into the background", async () => {
  vi.useFakeTimers();
  const client = new QueryClient();
  const foreground = new AbortController();
  subscribeToBotApprovalExpiry(client, foreground.signal);
  const queryFn = vi.fn(async () => []);
  const deadline = () => [{ pendingApprovalsExpireAt: new Date(Date.now() + 1_000).toISOString() }];
  client.setQueryData(mobileBotsKey, deadline());
  const stop = new QueryObserver(client, { queryKey: mobileBotsKey, queryFn, staleTime: Infinity }).subscribe(() => {});
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(queryFn).toHaveBeenCalledOnce();
    client.setQueryData(mobileBotsKey, deadline());
    foreground.abort();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(queryFn).toHaveBeenCalledOnce();
  } finally {
    foreground.abort();
    stop();
    client.clear();
    vi.useRealTimers();
  }
});
