import { queryKeys, taskKeys } from "@ownbot/client-core";
import type { QueryKey } from "@tanstack/react-query";
import type { Change } from "../api/changes";
import { mobileBotsKey, mobileChatsKey } from "../inbox/inbox";

/** A query to refetch after a change. `keepRunning` lets a refetch already in flight finish instead of restarting it. */
export type Invalidation = { queryKey: QueryKey; exact?: boolean; keepRunning?: boolean };

/**
 * The shared queries a change makes stale. Approvals and vault requests only follow changes that can add or
 * settle one: chats, groups and recovery, not command output or plan updates. While the change feed is up, the
 * safety tick refreshes nothing here; hints already carry every change since its ready.
 */
export function changeInvalidations(change: Change): Invalidation[] {
  if (change.topic === "chat-catchup" || change.topic === "computer-activity" || change.topic === "channel-read") return [];
  // A chat read changes its unread state, which applyReadChange sets in place; only the bot counts are read again.
  if (change.topic === "thread-read") return [{ queryKey: mobileBotsKey, keepRunning: true }];
  const recovery = change.topic === "chat-sync-fallback" || (change.topic === "safety" && !change.connected);
  if (change.topic === "safety" && change.connected) return [];
  const keys: Invalidation[] = [];
  if (change.topic === "thread" || change.topic === "ready") keys.push({ queryKey: queryKeys.routineCompletions });
  if (change.topic === "thread" || change.topic === "bots" || change.topic === "safety") keys.push({ queryKey: mobileChatsKey, keepRunning: true });
  if (change.topic === "bots" || change.topic === "ready" || recovery) keys.push({ queryKey: mobileBotsKey, keepRunning: true });
  if (change.topic === "tasks" || recovery) keys.push({ queryKey: taskKeys.all });
  if (change.topic === "channel") keys.push({ queryKey: queryKeys.channels, exact: true }, { queryKey: queryKeys.channel(change.id) });
  else if (change.topic === "ready") keys.push({ queryKey: queryKeys.channels });
  if (change.topic === "thread" || change.topic === "channel" || change.topic === "ready" || recovery) {
    keys.push({ queryKey: queryKeys.approvalInbox }, { queryKey: queryKeys.vaultRequests });
  }
  return keys;
}
