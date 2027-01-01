import { useEffect, useState } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { changeInvalidations, createBotApprovalRefresh, createInvalidationCoalescer, queryKeys, taskKeys } from "@ownbot/client-core";
import { ChangeEventSchema } from "@ownbot/contracts";
import { CHANGE_EVENTS_URL } from "../api/events";
import type { Bot } from "../api/bots";
import { userComputersKey } from "./auth/user-computers";
import { botChatsForThread, refreshChatList } from "./threads/chat-list-sync";
import { applyChatReadState } from "./threads/read-state";

const [threadKey, , currentHistoryKey] = queryKeys.threadMessages("");
const [chatKey] = queryKeys.chat("");
const [, , earlierHistoryKey] = queryKeys.earlierThreadMessages("", 0);
const [channelsKey, , channelTaskKind] = queryKeys.channelTask("", "");

const changeKeys = { bots: queryKeys.bots, userComputers: userComputersKey };

function executionThreadChannels(client: QueryClient, threadId: string) {
  const tasks = client.getQueriesData<{ channelId?: string; executionThreadId?: string | null }>({
    predicate: ({ queryKey: [root, , kind] }) => root === channelsKey && kind === channelTaskKind,
  });
  return tasks.flatMap(([, task]) => task?.executionThreadId === threadId && task.channelId
    ? [{ queryKey: queryKeys.channel(task.channelId) }] : []);
}

const REOPEN_FIRST_MS = 1_000;
const REOPEN_MAX_MS = 30_000;
/** Three missed server pings (sent every 15 s). */
const SILENCE_MS = 45_000;

export function subscribeToChanges(client: QueryClient, onReady?: (ready: boolean) => void): () => void {
  const approvals = createBotApprovalRefresh(() => {
    void client.invalidateQueries({ queryKey: queryKeys.bots, exact: true, refetchType: "active" });
  });
  const updateApprovals = () => approvals.update(client.getQueryData<Bot[]>(queryKeys.bots));
  updateApprovals();
  const unsubscribe = client.getQueryCache().subscribe(updateApprovals);
  const foreground = subscribeToForeground(() => resyncActiveChanges(client));
  const cleanup = () => {
    foreground?.();
    unsubscribe();
    approvals.dispose();
  };
  if (typeof EventSource === "undefined") return cleanup;
  let source: EventSource;
  let reopen: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let resync: ReturnType<typeof setTimeout> | undefined;
  const invalidate = createInvalidationCoalescer((filters, options) => filters.queryKey === queryKeys.chatList
    ? refreshChatList(client) : client.invalidateQueries(filters, options));
  let wait = REOPEN_FIRST_MS;
  const didDisconnect = () => {
    clearTimeout(resync);
    onReady?.(false);
  };
  const retry = () => {
    clearTimeout(silence);
    source.close();
    didDisconnect();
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
    listen(client, source, invalidate.add, alive, () => {
      wait = REOPEN_FIRST_MS;
      onReady?.(true);
      clearTimeout(resync);
      resync = setTimeout(() => resyncActiveChanges(client), Math.random() * 5_000);
    }, () => {
      didDisconnect();
      // The browser retries a dropped connection itself, but gives up for good after an HTTP error
      // (a proxy's 502 while the server restarts): open a new feed, backing off.
      if (source.readyState === EventSource.CLOSED && reopen === undefined) retry();
    });
  };
  open();
  return () => {
    cleanup();
    invalidate.dispose();
    clearTimeout(reopen);
    clearTimeout(silence);
    source.close();
    didDisconnect();
  };
}

function listen(client: QueryClient, source: EventSource, add: ReturnType<typeof createInvalidationCoalescer>["add"], onFrame: () => void, onReady: () => void, onError: () => void) {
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
    const keys = changeInvalidations(change, changeKeys);
    switch (change.topic) {
      case "bots":
        keys.push({ queryKey: taskKeys.all }, { queryKey: queryKeys.computerActivities });
        break;
      case "computer-activity":
        keys.push({ queryKey: queryKeys.computerActivity(change.id) });
        break;
      case "thread": {
        const earlier = client.getQueryCache().findAll({
          predicate: ({ queryKey: [root, id, kind] }) => root === threadKey && id === change.id && kind === earlierHistoryKey,
        });
        keys.push({ queryKey: queryKeys.threadMessages(change.id) }, ...earlier.map(({ queryKey }) => ({ queryKey, exact: true })),
          { queryKey: queryKeys.chat(change.id) }, { queryKey: queryKeys.chatList }, { queryKey: queryKeys.bots },
          { queryKey: botChatsForThread(client, change.id) },
          ...executionThreadChannels(client, change.id));
        break;
      }
      case "thread-read":
        applyChatReadState(client, change.id, change.position);
        break;
    }
    add(keys);
  });
  source.addEventListener("ready", () => {
    onFrame();
    onReady();
  });
  source.addEventListener("error", onError);
}

function resyncActiveChanges(client: QueryClient) {
  const filters = { refetchType: "active" } as const;
  const options = { cancelRefetch: false } as const;
  const keys = [...changeInvalidations({ topic: "ready" }, changeKeys),
    { queryKey: queryKeys.computerActivities }, { queryKey: queryKeys.botChatsRoot }];
  for (const key of keys) void client.invalidateQueries({ ...key, ...filters }, options);
  void refreshChatList(client);
  void client.invalidateQueries({ ...filters, type: "active", predicate: ({ queryKey: [root, , kind] }) =>
    root === chatKey || (root === threadKey && (kind === currentHistoryKey || kind === earlierHistoryKey)) }, options);
}

function subscribeToForeground(refresh: () => void) {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  let hiddenAt = document.visibilityState === "hidden" ? Date.now() : undefined;
  const update = () => {
    if (document.visibilityState === "hidden") {
      hiddenAt ??= Date.now();
      return;
    }
    const elapsed = hiddenAt === undefined ? 0 : Date.now() - hiddenAt;
    hiddenAt = undefined;
    if (elapsed > 60_000) refresh();
  };
  document.addEventListener("visibilitychange", update);
  window.addEventListener("focus", update);
  return () => {
    document.removeEventListener("visibilitychange", update);
    window.removeEventListener("focus", update);
  };
}

export function useChangeEvents() {
  const client = useQueryClient();
  const [ready, setReady] = useState(false);
  useEffect(() => subscribeToChanges(client, setReady), [client]);
  return ready;
}
