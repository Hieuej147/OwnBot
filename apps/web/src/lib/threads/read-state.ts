import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import { queryKeys, threadReadObservation, type ThreadReadVisit } from "@ownbot/client-core";
import type { ThreadHistoryResponse, ThreadPage, ThreadReadPosition } from "@ownbot/contracts";
import type { Bot } from "../../api/bots";
import { updateReadState, type Thread } from "../../api/threads";

const unreadActions = new EventTarget();

export function applyChatReadState(client: QueryClient, id: string, position: ThreadReadPosition) {
  const pages = client.getQueryData<InfiniteData<ThreadPage>>(queryKeys.chatList);
  const chat = client.getQueryData<Thread>(queryKeys.chat(id));
  const cached = chat ?? pages?.pages.flatMap((page) => page.threads).find((thread) => thread.id === id)
    ?? client.getQueriesData<Thread[]>({ queryKey: queryKeys.botChatsRoot })
      .flatMap(([, threads]) => threads ?? []).find((thread) => thread.id === id);
  const patch = <T extends Thread>(thread: T): T => thread.id === id && thread.unread !== position.unread
    ? { ...thread, unread: position.unread } : thread;
  const historyKey = queryKeys.threadMessages(id);
  const history = client.getQueryData<ThreadHistoryResponse>(historyKey);
  const previous = history?.readPosition;
  if (history && (!previous || previous.seq !== position.seq || previous.manualUnreadSeq !== position.manualUnreadSeq
    || previous.unread !== position.unread)) {
    client.setQueryData(historyKey, { ...history, readPosition: position });
  }
  if (chat && chat.unread !== position.unread) client.setQueryData(queryKeys.chat(id), patch(chat));
  if (pages?.pages.some((page) => page.threads.some((thread) => thread.id === id && thread.unread !== position.unread))) {
    client.setQueryData(queryKeys.chatList, { ...pages, pages: pages.pages.map((page) =>
      page.threads.some((thread) => thread.id === id) ? { ...page, threads: page.threads.map(patch) } : page) });
  }
  if (!cached) return;
  const botChatsKey = queryKeys.botChats(cached.botId);
  const botChats = client.getQueryData<Thread[]>(botChatsKey);
  if (botChats?.some((thread) => thread.id === id && thread.unread !== position.unread)) {
    client.setQueryData(botChatsKey, botChats.map(patch));
  }
  if (cached.unread === position.unread) return;
  const delta = position.unread ? 1 : -1;
  client.setQueryData<Bot[]>(queryKeys.bots, (bots) => bots?.map((bot) => bot.id === cached.botId
    ? { ...bot, unreadChats: Math.max(0, bot.unreadChats + delta) } : bot));
}

export function useMarkChatUnread(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => {
      unreadActions.dispatchEvent(new Event(id));
      return updateReadState(id, { action: "unread" });
    },
    onSuccess: (position) => applyChatReadState(client, id, position),
  });
}

export function useReadVisibleChat(id: string, position: ThreadReadPosition | undefined, rendered: boolean,
  anchorSelector?: string, fixedCardVisible = false) {
  const client = useQueryClient();
  const visit = useRef<ThreadReadVisit>({});
  const end = useRef<HTMLDivElement>(null);
  const [visibleSeq, setVisibleSeq] = useState<number>();
  const seq = position?.seq;
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    const suppress = () => { visit.current = { ...visit.current, suppressed: true }; };
    unreadActions.addEventListener(id, suppress);
    return () => unreadActions.removeEventListener(id, suppress);
  }, [id]);

  useEffect(() => {
    const update = () => setFocused(document.visibilityState === "visible" && document.hasFocus());
    update();
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, []);

  useEffect(() => {
    if (!rendered || seq === undefined || !end.current || typeof IntersectionObserver === "undefined") return;
    const marker = end.current;
    const transcript = marker.parentElement;
    let anchor: Element | null = null;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries.find((item) => item.target === anchor);
      if (entry) setVisibleSeq(entry.isIntersecting ? seq : undefined);
    });
    const observeAnchor = () => {
      const next = anchorSelector ? transcript?.querySelector(anchorSelector) ?? null : marker;
      if (next === anchor) return;
      observer.disconnect();
      anchor = next;
      setVisibleSeq(undefined);
      if (anchor) observer.observe(anchor);
    };
    observeAnchor();
    // A delivery can move to a new message row while the read target stays the same.
    const changes = anchorSelector && transcript && typeof MutationObserver !== "undefined"
      ? new MutationObserver(observeAnchor) : undefined;
    if (changes && transcript) changes.observe(transcript, { childList: true, subtree: true });
    return () => { changes?.disconnect(); observer.disconnect(); };
  }, [anchorSelector, rendered, seq]);

  useEffect(() => {
    const visible = fixedCardVisible || (seq !== undefined && visibleSeq === seq);
    const next = threadReadObservation(visit.current, position, rendered && visible && focused &&
      document.visibilityState === "visible" && document.hasFocus());
    visit.current = next.visit;
    if (next.request === undefined) return;
    void updateReadState(id, { action: "read", seq: next.request })
      .then((position) => applyChatReadState(client, id, position)).catch(() => undefined);
  }, [client, fixedCardVisible, focused, id, position, rendered, seq, visibleSeq]);

  return end;
}
