import { createContext, useEffect, useState } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { queryKeys, taskKeys } from "@ownbot/client-core";
import { ChangeEventSchema, type ThreadHistoryResponse } from "@ownbot/contracts";
import { CHANGE_EVENTS_URL } from "../api/events";
import { refreshChatReadState } from "./threads/read-state";

const [threadKey, , currentHistoryKey] = queryKeys.threadMessages("");
const [, , earlierHistoryKey] = queryKeys.earlierThreadMessages("", 0);
const [channelsKey, , channelTaskKind] = queryKeys.channelTask("", "");

/**
 * A group task runs in its bot's execution thread. Whether it waits for the person comes from that
 * run's questions and approvals, which announce the thread, not the group: refresh the groups whose
 * cached tasks run there.
 */
function invalidateExecutionThreadChannels(client: QueryClient, threadId: string): void {
  const tasks = client.getQueriesData<{ channelId?: string; executionThreadId?: string | null }>({
    predicate: ({ queryKey: [root, , kind] }) => root === channelsKey && kind === channelTaskKind,
  });
  const channelIds = new Set(tasks.flatMap(([, task]) => task?.executionThreadId === threadId && task.channelId ? [task.channelId] : []));
  for (const channelId of channelIds) void client.invalidateQueries({ queryKey: queryKeys.channel(channelId) });
}
export const ChangeFeedReady = createContext(false);

const REOPEN_FIRST_MS = 1_000;
const REOPEN_MAX_MS = 30_000;
/** Three missed server pings (sent every 15 s). */
const SILENCE_MS = 45_000;

export function subscribeToChanges(client: QueryClient, onReady?: (ready: boolean) => void): (() => void) | undefined {
  if (typeof EventSource === "undefined") return;
  let source: EventSource;
  let reopen: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let wait = REOPEN_FIRST_MS;
  const retry = () => {
    clearTimeout(silence);
    source.close();
    onReady?.(false);
    reopen = setTimeout(open, wait);
    wait = Math.min(wait * 2, REOPEN_MAX_MS);
  };
  // A socket left half open (the laptop slept, the network changed) raises no error: the pings stop.
  const alive = () => {
    clearTimeout(silence);
    silence = setTimeout(retry, SILENCE_MS);
  };
  const open = () => {
    reopen = undefined;
    source = new EventSource(CHANGE_EVENTS_URL, { withCredentials: true });
    alive();
    source.addEventListener("ping", alive);
    listen(client, source, alive, () => {
      wait = REOPEN_FIRST_MS;
      onReady?.(true);
    }, () => {
      onReady?.(false);
      // The browser retries a dropped connection itself, but gives up for good after an HTTP error
      // (a proxy's 502 while the server restarts): open a new feed, backing off.
      if (source.readyState === EventSource.CLOSED && reopen === undefined) retry();
    });
  };
  open();
  return () => {
    clearTimeout(reopen);
    clearTimeout(silence);
    source.close();
    onReady?.(false);
  };
}

function listen(client: QueryClient, source: EventSource, onFrame: () => void, onReady: () => void, onError: () => void) {
  source.addEventListener("changed", (event) => {
    onFrame();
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
      case "tasks":
        void client.invalidateQueries({ queryKey: taskKeys.all });
        break;
      case "bots":
        void client.invalidateQueries({ queryKey: taskKeys.all });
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
        void client.invalidateQueries({ queryKey: queryKeys.approvalInbox });
        void client.invalidateQueries({ queryKey: queryKeys.routineCompletions });
        void client.invalidateQueries({ queryKey: queryKeys.threadMessages(change.id) });
        void client.invalidateQueries({ predicate: ({ queryKey: [root, id, kind] }) => root === threadKey && id === change.id && kind === earlierHistoryKey });
        invalidateExecutionThreadChannels(client, change.id);
        refreshChatReadState(client, change.id);
        break;
      case "thread-read":
        // Only the read position moved: keep the history on screen and refresh the unread counts.
        client.setQueryData<ThreadHistoryResponse>(queryKeys.threadMessages(change.id),
          (history) => history && { ...history, readPosition: change.position });
        refreshChatReadState(client, change.id);
        break;
      case "channel-read":
        // The web client shows no unread state for groups, so a group read changes nothing here.
        break;
    }
  });
  source.addEventListener("ready", () => {
    onFrame();
    onReady();
    void client.invalidateQueries({ queryKey: taskKeys.all });
    void client.invalidateQueries({ queryKey: queryKeys.approvalInbox });
    void client.invalidateQueries({ queryKey: queryKeys.routineCompletions });
    void client.invalidateQueries({ queryKey: queryKeys.bots });
    void client.invalidateQueries({ queryKey: queryKeys.channels });
    void client.invalidateQueries({ queryKey: queryKeys.computerActivities });
    void client.invalidateQueries({ predicate: ({ queryKey: [root, , kind] }) => root === threadKey && (kind === currentHistoryKey || kind === earlierHistoryKey) });
    void client.invalidateQueries({ queryKey: queryKeys.chatList });
  });
  source.addEventListener("error", onError);
}

export function useChangeEvents() {
  const client = useQueryClient();
  const [ready, setReady] = useState(false);
  useEffect(() => subscribeToChanges(client, setReady), [client]);
  return ready;
}
