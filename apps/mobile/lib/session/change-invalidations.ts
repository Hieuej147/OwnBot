import { changeInvalidations as sharedInvalidations } from "@ownbot/client-core";
import type { Change } from "../api/changes";
import { mobileBotsKey, mobileChatsKey } from "../inbox/inbox";

export function changeInvalidations(change: Change) {
  if (change.topic === "chat-catchup") return [];
  return sharedInvalidations(change, { bots: mobileBotsKey, chats: mobileChatsKey, refreshBotsOnRead: true, refreshVaultRequests: true });
}
