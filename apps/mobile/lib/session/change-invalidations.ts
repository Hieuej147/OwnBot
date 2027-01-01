import { changeInvalidations as sharedInvalidations, createBotApprovalRefresh } from "@ownbot/client-core";
import type { QueryClient } from "@tanstack/react-query";
import type { Change } from "../api/changes";
import { mobileBotsKey, type Inbox } from "../inbox/inbox";

export function changeInvalidations(change: Change) {
  if (change.topic === "chat-catchup") return [];
  return sharedInvalidations(change, { bots: mobileBotsKey, refreshBotsOnRead: true });
}

export function subscribeToBotApprovalExpiry(client: QueryClient, signal: AbortSignal) {
  if (signal.aborted) return;
  const approvals = createBotApprovalRefresh(() => {
    void client.invalidateQueries({ queryKey: mobileBotsKey, exact: true, refetchType: "active" });
  });
  const update = () => approvals.update(client.getQueryData<Inbox["bots"]>(mobileBotsKey));
  update();
  const unsubscribe = client.getQueryCache().subscribe(update);
  signal.addEventListener("abort", () => { unsubscribe(); approvals.dispose(); }, { once: true });
}
