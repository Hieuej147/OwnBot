import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { queryKeys, threadReadObservation, type ThreadReadVisit } from "@ownbot/client-core";
import type { ThreadReadPosition } from "@ownbot/contracts";
import { updateReadState } from "../../api/threads";

const unreadActions = new EventTarget();

export function refreshChatReadState(client: QueryClient, id: string) {
  void client.invalidateQueries({ queryKey: queryKeys.chatList });
  void client.invalidateQueries({ queryKey: queryKeys.chat(id) });
  void client.invalidateQueries({ queryKey: queryKeys.bots, exact: true });
}

export function useMarkChatUnread(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => {
      unreadActions.dispatchEvent(new Event(id));
      return updateReadState(id, { action: "unread" });
    },
    onSuccess: () => refreshChatReadState(client, id),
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
    const anchor = anchorSelector ? end.current.parentElement?.querySelector(anchorSelector) : end.current;
    if (!anchor) return;
    const observer = new IntersectionObserver(([entry]) => setVisibleSeq(entry?.isIntersecting ? seq : undefined));
    observer.observe(anchor);
    return () => observer.disconnect();
  }, [anchorSelector, rendered, seq]);

  useEffect(() => {
    const visible = fixedCardVisible || (seq !== undefined && visibleSeq === seq);
    const next = threadReadObservation(visit.current, position, rendered && visible && focused &&
      document.visibilityState === "visible" && document.hasFocus());
    visit.current = next.visit;
    if (next.request === undefined) return;
    void updateReadState(id, { action: "read", seq: next.request })
      .then(() => refreshChatReadState(client, id)).catch(() => undefined);
  }, [client, fixedCardVisible, focused, id, position, rendered, seq, visibleSeq]);

  return end;
}
