import { queryKeys, taskKeys } from "@ownbot/client-core";
import { expect, test } from "vitest";
import { mobileBotsKey, mobileChatsKey } from "../inbox/inbox";
import { changeInvalidations } from "./change-invalidations";

const keys = (change: Parameters<typeof changeInvalidations>[0]) => changeInvalidations(change).map(({ queryKey }) => queryKey);
const thread = "00000000-0000-4000-8000-000000000001";
const approvals = [queryKeys.approvalInbox, queryKeys.vaultRequests];

test("command output and plan updates do not refetch approvals or vault requests", () => {
  expect(keys({ topic: "computer-activity", id: thread })).toEqual([]);
  expect(keys({ topic: "tasks" })).toEqual([taskKeys.all]);
});

test("chat, group and recovery changes still refetch approvals and vault requests", () => {
  expect(keys({ topic: "thread", id: thread })).toEqual(expect.arrayContaining([mobileChatsKey, queryKeys.routineCompletions, ...approvals]));
  expect(keys({ topic: "channel", id: thread })).toEqual(expect.arrayContaining([queryKeys.channels, queryKeys.channel(thread), ...approvals]));
  expect(keys({ topic: "ready" })).toEqual(expect.arrayContaining([queryKeys.channels, ...approvals]));
  expect(keys({ topic: "bots" })).toEqual([mobileChatsKey, mobileBotsKey]);
});

test("a new change feed reads the bots again: their counts may have moved, and a failed read while the host was away clears", () => {
  expect(keys({ topic: "ready" })).toEqual(expect.arrayContaining([mobileBotsKey]));
  // Chat catch-up merges the chat list itself on ready.
  expect(keys({ topic: "ready" })).not.toEqual(expect.arrayContaining([mobileChatsKey]));
});

test("the safety tick refreshes lists only while the change feed is down", () => {
  expect(keys({ topic: "safety", connected: true })).toEqual([]);
  expect(keys({ topic: "safety", connected: false })).toEqual(expect.arrayContaining([mobileChatsKey, mobileBotsKey, taskKeys.all, ...approvals]));
});

test("a read change refetches only the bot unread counts, never chat, group or approval content", () => {
  expect(changeInvalidations({ topic: "thread-read", id: thread, position: { seq: 3, manualUnreadSeq: 0, unread: false } }))
    .toEqual([{ queryKey: mobileBotsKey, keepRunning: true }]);
  expect(keys({ topic: "channel-read", id: thread, position: { seq: 3, readSeq: 3, unread: false } })).toEqual([]);
});
