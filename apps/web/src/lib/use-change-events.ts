import { useEffect } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import { ChangeEventSchema } from "@ownbot/contracts";
import { CHANGE_EVENTS_URL } from "../api/events";
import { refreshChatReadState } from "./threads/read-state";

const [threadKey, , currentHistoryKey] = queryKeys.threadMessages("");
const [, , earlierHistoryKey] = queryKeys.earlierThreadMessages("", 0);

export function subscribeToChanges(client: QueryClient): (() => void) | undefined {
  if (typeof EventSource === "undefined") return;
  const source = new EventSource(CHANGE_EVENTS_URL, { withCredentials: true });
  source.addEventListener("changed", (event) => {
    let value: unknown;
    try {
      value = JSON.parse(event.data);
    } catch {
      return;
    }
    const parsed = ChangeEventSchema.safeParse(value);
    if (!parsed.success) return;
    const change = parsed.data;
    switch (change.topic) {
      case "bots":
        void client.invalidateQueries({ queryKey: queryKeys.bots });
        void client.invalidateQueries({ queryKey: queryKeys.computerActivities });
        break;
      case "channel":
        void client.invalidateQueries({ queryKey: queryKeys.channel(change.id) });
        break;
      case "computer-activity":
        void client.invalidateQueries({ queryKey: queryKeys.computerActivity(change.id) });
        break;
      case "thread":
        void client.invalidateQueries({ queryKey: queryKeys.threadMessages(change.id) });
        void client.invalidateQueries({ predicate: ({ queryKey: [root, id, kind] }) => root === threadKey && id === change.id && kind === earlierHistoryKey });
        refreshChatReadState(client, change.id);
        break;
    }
  });
  source.addEventListener("ready", () => {
    void client.invalidateQueries({ queryKey: queryKeys.bots });
    void client.invalidateQueries({ queryKey: queryKeys.channels });
    void client.invalidateQueries({ queryKey: queryKeys.computerActivities });
    void client.invalidateQueries({ predicate: ({ queryKey: [root, , kind] }) => root === threadKey && (kind === currentHistoryKey || kind === earlierHistoryKey) });
    void client.invalidateQueries({ queryKey: queryKeys.chatList });
  });
  return () => source.close();
}

export function useChangeEvents() {
  const client = useQueryClient();
  useEffect(() => subscribeToChanges(client), [client]);
}
