import { useCallback, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { threadReadObservation, type ThreadReadVisit } from "@ownbot/client-core";
import type { ThreadReadPosition } from "@ownbot/contracts";
import type { HostRequest } from "../api/host";
import { cacheChatUnread, updateChatReadState } from "../inbox/inbox";
import { useSessionServices } from "../session/session-root";

export function useChatRead(id: string, position: ThreadReadPosition | undefined, focused: boolean,
  foreground: AbortSignal | undefined, request: HostRequest, displayed: boolean) {
  const visit = useRef<ThreadReadVisit>({});
  const { changes, saved } = useSessionServices();
  const client = useQueryClient();
  const active = useRef<AbortSignal | undefined>(undefined);
  const suppress = useCallback(() => { visit.current = { ...visit.current, suppressed: true }; }, []);

  useEffect(() => {
    if (!focused) visit.current = {};
  }, [focused]);

  useEffect(() => {
    if (!focused || !foreground) return;
    const stop = new AbortController();
    active.current = AbortSignal.any([foreground, stop.signal]);
    return () => stop.abort();
  }, [focused, foreground]);

  useEffect(() => {
    const signal = active.current;
    if (!focused || !foreground || !signal || signal.aborted) return;
    visit.current = threadReadObservation(visit.current, position, false).visit;
    if (!displayed) return;
    const frame = requestAnimationFrame(() => {
      if (signal.aborted) return;
      const next = threadReadObservation(visit.current, position, true);
      visit.current = next.visit;
      const seq = next.request;
      if (seq === undefined) return;
      void updateChatReadState(request, id, { action: "read", seq }, signal).then((state) => {
        if (signal.aborted || (visit.current.seen?.seq ?? 0) > state.seq) return;
        cacheChatUnread(client, id, state.unread);
        void saved.updateUnread(id, state.unread, foreground);
        changes.publish({ topic: "thread", id });
      }).catch(() => {
        if (signal.aborted && visit.current.requested === seq) delete visit.current.requested;
      });
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [changes, client, displayed, focused, foreground, id, position, request, saved]);

  return suppress;
}
