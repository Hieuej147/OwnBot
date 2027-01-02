import type { ChangeEvent } from "@ownbot/contracts";
import { queryKeys } from "./query-keys.js";
import { taskKeys } from "./tasks.js";

type QueryKey = readonly unknown[];
type ChangeInvalidation = { queryKey: QueryKey; exact?: boolean };
type ChangeHint = ChangeEvent | { topic: "ready" | "chat-sync-fallback" } | { topic: "safety"; connected: boolean };
type ChangeKeys = { bots: QueryKey; refreshBotsOnRead?: boolean; userComputers?: QueryKey };

/** Shared invalidations. Screens handle their own history, read patches and chat catch-up. */
export function changeInvalidations(change: ChangeHint, app: ChangeKeys): ChangeInvalidation[] {
  const { topic } = change;
  if (topic === "computer-activity" || topic === "channel-read" || (topic === "safety" && change.connected)) return [];
  if (topic === "thread-read") return app.refreshBotsOnRead ? [{ queryKey: app.bots }] : [];
  const recovery = topic === "chat-sync-fallback" || topic === "safety";
  const keys: ChangeInvalidation[] = [];
  if (topic === "thread" || topic === "ready") keys.push({ queryKey: queryKeys.routineCompletions });
  if (topic === "bots" || topic === "ready" || recovery) keys.push({ queryKey: app.bots });
  if (topic === "tasks" || topic === "ready" || recovery) keys.push({ queryKey: taskKeys.all });
  if (topic === "channel") keys.push({ queryKey: queryKeys.channels, exact: true }, { queryKey: queryKeys.channel(change.id) });
  else if (topic === "ready") keys.push({ queryKey: queryKeys.channels });
  if (topic === "thread" || topic === "channel" || topic === "ready" || recovery) {
    keys.push({ queryKey: queryKeys.approvalInbox });
  }
  const refreshSettings = topic === "ready" || recovery;
  if (topic === "invitations" || refreshSettings) keys.push({ queryKey: queryKeys.hostInvitations });
  if (topic === "vault-requests" || refreshSettings) keys.push({ queryKey: queryKeys.vaultRequests });
  if (app.userComputers && (topic === "user-computers" || refreshSettings)) keys.push({ queryKey: app.userComputers });
  return keys;
}

export function createInvalidationCoalescer(invalidate: (filters: ChangeInvalidation & { refetchType: "active" },
  options: { cancelRefetch: false }) => unknown) {
  const pending = new Map<string, ChangeInvalidation>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    add(keys: readonly ChangeInvalidation[]) {
      for (const key of keys) {
        const token = JSON.stringify([key.queryKey, !!key.exact]);
        pending.set(token, key);
      }
      if (pending.size && timer === undefined) timer = setTimeout(() => {
        timer = undefined;
        const keys = [...pending.values()];
        pending.clear();
        for (const key of keys) void invalidate({ ...key, refetchType: "active" }, { cancelRefetch: false });
      }, 250);
    },
    dispose() {
      clearTimeout(timer);
      timer = undefined;
      pending.clear();
    },
  };
}
