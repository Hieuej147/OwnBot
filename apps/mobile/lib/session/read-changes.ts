import type { QueryClient } from "@tanstack/react-query";
import type { Change } from "../api/changes";
import { cacheChatUnread } from "../inbox/inbox";
import type { SavedChats } from "../saved/saved-chats";

/** A chat read or marked unread, here or on another device, changes only its unread state: update it in place. */
export function applyReadChange(client: QueryClient, saved: Pick<SavedChats, "updateUnread">, change: Change) {
  if (change.topic !== "thread-read") return;
  cacheChatUnread(client, change.id, change.position.unread);
  void saved.updateUnread(change.id, change.position.unread);
}
