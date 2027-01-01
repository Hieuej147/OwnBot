import { catchUpChatPages, mergeChatPages, type ChatPages } from "@ownbot/client-core";
import type { ThreadRecord } from "@ownbot/contracts";
import { infiniteQueryOptions, type QueryClient } from "@tanstack/react-query";
import type { ChangeFeed } from "../api/changes";
import type { HostRequest } from "../api/host";
import { HostResponseError } from "../api/json";
import { readChatHistory, saveChatHistory, type ChatHistorySnapshot } from "../chat/chat-history";
import type { SavedChats } from "../saved/saved-chats";
import { listChats, mobileBotsKey, mobileChatsKey, orderedChats, type Inbox } from "./inbox";

const chatSyncKey = ["mobile", "chat-watermark"] as const;
export { mergeChatPages };

export function chatListOptions(request: HostRequest, foreground?: AbortSignal) {
  return infiniteQueryOptions({
    queryKey: mobileChatsKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ signal, pageParam }) => listChats(request, foreground ? AbortSignal.any([foreground, signal]) : signal, pageParam),
    getNextPageParam: (page, _pages, _parameter, parameters) =>
      page.nextCursor && !parameters.includes(page.nextCursor) ? page.nextCursor : undefined,
  });
}

export function catchUpChats(request: HostRequest, signal: AbortSignal, since: string | undefined,
  apply: Parameters<typeof catchUpChatPages>[3], fallback: () => Promise<void>, now = Date.now()) {
  return catchUpChatPages((signal, cursor, watermark) => listChats(request, signal, cursor, watermark),
    signal, since, apply, fallback, { now });
}

/** How many changed saved chats get their history copied in one catch-up. Older ones refresh when opened. */
export const CATCHUP_HISTORIES = 20;
const CATCHUP_PARALLEL = 3;

/**
 * Copies the history of the changed chats that have a saved copy, most recently updated first, a few at a
 * time, so the chat list is not held up behind a long queue. The first failure stops further copies.
 */
export async function copyChangedHistories(rows: ReadonlyMap<string, ThreadRecord>, local: ReadonlySet<string>, signal: AbortSignal,
  copy: (thread: ThreadRecord) => Promise<void>) {
  const targets = [...rows.values()].filter((thread) => local.has(thread.id) && !thread.archivedAt)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, CATCHUP_HISTORIES);
  let next = 0;
  let failed = false;
  async function worker() {
    while (next < targets.length && !failed && !signal.aborted) {
      const thread = targets[next++]!;
      try { await copy(thread); } catch (error) { failed = true; throw error; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CATCHUP_PARALLEL, targets.length) }, worker));
}

export function saveInboxSnapshot(saved: SavedChats, data: Pick<ChatPages, "pages">, bots: Inbox["bots"], signal: AbortSignal) {
  return saved.writeInbox({
    threads: orderedChats(data.pages.flatMap((page) => page.threads)), bots,
    syncedAt: data.pages[0]?.syncedAt, nextCursor: data.pages.at(-1)?.nextCursor,
  }, signal);
}

export function startChatCatchup(client: QueryClient, saved: SavedChats, changes: ChangeFeed,
  request: HostRequest, signal: AbortSignal) {
  if (signal.aborted) return;
  const readPages = () => client.getQueryData<ChatPages>(mobileChatsKey);
  function watermark() {
    const base = readPages()?.pages[0]?.syncedAt;
    const empty = client.getQueryData<{ base: string; syncedAt: string }>(chatSyncKey);
    return empty && empty.base === base ? empty.syncedAt : base;
  }
  const stored = readPages() ? Promise.resolve(undefined) : saved.readInbox();
  const hydrate = stored.then((inbox) => {
    if (signal.aborted || !inbox?.syncedAt || readPages()) return;
    client.setQueryData<ChatPages>(mobileChatsKey, { pages: [{
      threads: inbox.threads, syncedAt: inbox.syncedAt, nextCursor: inbox.nextCursor ?? null,
    }], pageParams: [undefined] });
    if (!client.getQueryData(mobileBotsKey)) client.setQueryData(mobileBotsKey, inbox.bots);
  });

  async function persist(data: ChatPages) {
    const bots = client.getQueryData<Inbox["bots"]>(mobileBotsKey) ?? (await stored)?.bots ?? [];
    if (!signal.aborted) await saveInboxSnapshot(saved, data, bots, signal);
  }

  async function full(notify = true) {
    if (notify) changes.publish({ topic: "chat-sync-fallback" });
    const data = await client.fetchInfiniteQuery(chatListOptions(request, signal));
    if (!signal.aborted) await persist(data);
  }

  async function apply(rows: ReadonlyMap<string, ThreadRecord>, syncedAt: string, since: string) {
    if (!rows.size) {
      const base = readPages()?.pages[0]?.syncedAt;
      if (base && watermark() === since) {
        client.setQueryData(chatSyncKey, { base, syncedAt });
        await saved.advanceInboxSync(since, syncedAt, signal);
      }
      return;
    }
    const copied = new Map<string, ChatHistorySnapshot>();
    const local = new Set(await saved.chatIds());
    for (const [id, thread] of rows) {
      if (signal.aborted) return;
      if (local.has(id) && thread.archivedAt) await saved.removeChat(id, signal);
    }
    await copyChangedHistories(rows, local, signal, async (thread) => {
      try {
        const snapshot = await readChatHistory(request, thread.id, signal);
        if (signal.aborted) return;
        await saveChatHistory(saved, thread, snapshot, signal);
        copied.set(thread.id, snapshot);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof HostResponseError && (error.status === 403 || error.status === 404)) await saved.removeChat(thread.id, signal);
        throw error;
      }
    });
    if (signal.aborted) return;
    // Let an already requested inbox page finish before merging so it cannot overwrite the delta.
    await client.getQueryCache().find({ queryKey: mobileChatsKey, exact: true })?.promise?.catch(() => undefined);
    if (signal.aborted) return;
    const data = client.setQueryData<ChatPages>(mobileChatsKey, (current) => current && mergeChatPages(current, rows, syncedAt));
    if (!data) throw new Error("The chat list changed during synchronization.");
    for (const [id, thread] of rows) {
      const key = ["mobile", "chat", id];
      if (client.getQueryState(key)) client.setQueryData(key, thread);
      const snapshot = copied.get(id);
      changes.publish({ topic: "chat-catchup", thread, ...(snapshot ? { snapshot } : {}) });
    }
    await persist(data);
  }

  let pending = false;
  let running = false;
  async function drain() {
    if (running || signal.aborted) return;
    running = true;
    try {
      await hydrate;
      if (!signal.aborted && !readPages() && !pending) await full(false);
      while (pending && !signal.aborted) {
        pending = false;
        await catchUpChats(request, signal, watermark(), apply, full);
      }
    } catch { /* The list query exposes the full refresh error. Ready or safety can retry. */ }
    finally {
      running = false;
      if (pending && !signal.aborted) void drain();
    }
  }
  const unsubscribe = changes.subscribe((change) => {
    if (change.topic !== "ready" && !(change.topic === "safety" && !readPages())) return;
    pending = true;
    void drain();
  });
  signal.addEventListener("abort", unsubscribe, { once: true });
  void drain();
}
