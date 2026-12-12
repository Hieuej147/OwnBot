import { useEffect } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import { ChangeEventSchema } from "@ownbot/contracts";
import { CHANGE_EVENTS_URL } from "../api/events";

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
    }
  });
  source.addEventListener("ready", () => {
    void client.invalidateQueries({ queryKey: queryKeys.bots });
    void client.invalidateQueries({ queryKey: queryKeys.channels });
    void client.invalidateQueries({ queryKey: queryKeys.computerActivities });
  });
  return () => source.close();
}

export function useChangeEvents() {
  const client = useQueryClient();
  useEffect(() => subscribeToChanges(client), [client]);
}
