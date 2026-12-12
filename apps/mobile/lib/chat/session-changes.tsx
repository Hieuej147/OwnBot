import { queryKeys } from "@ownbot/client-core";
import type { ChangeEvent } from "@ownbot/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { SAFETY_POLL_MS, watchHostChanges } from "../api/changes";
import { foregroundRequest } from "../api/host";
import { useSession } from "../session/session";

function createChanges(client: QueryClient) {
  const listeners = new Set<(change: ChangeEvent | undefined) => void>();
  function refreshWaiting() {
    void client.invalidateQueries({ queryKey: queryKeys.approvalInbox });
    void client.invalidateQueries({ queryKey: queryKeys.vaultRequests });
  }
  return {
    refreshWaiting,
    publish(change?: ChangeEvent) {
      if (!change || change.topic === "thread") {
        refreshWaiting();
        if (change) void client.invalidateQueries({ queryKey: queryKeys.threadMessages(change.id) });
      }
      for (const listener of listeners) listener(change);
    },
    watchThread(id: string, signal: AbortSignal, refresh: () => void) {
      return new Promise<void>((resolve) => {
        if (signal.aborted) { resolve(); return; }
        const listener = (change: ChangeEvent | undefined) => {
          if (!change || (change.topic === "thread" && change.id === id)) refresh();
        };
        listeners.add(listener);
        signal.addEventListener("abort", () => { listeners.delete(listener); resolve(); }, { once: true });
      });
    },
  };
}

const ChangeContext = createContext<ReturnType<typeof createChanges> | undefined>(undefined);
const DraftContext = createContext<Map<string, string> | undefined>(undefined);

export function useChatChanges() {
  const changes = useContext(ChangeContext);
  if (!changes) throw new Error("The chat change feed requires a session.");
  return changes;
}

export function useChatDrafts() {
  const drafts = useContext(DraftContext);
  if (!drafts) throw new Error("Chat drafts require a session.");
  return drafts;
}

export function SessionContentProvider({ children }: { children: ReactNode }) {
  const { request, foreground } = useSession();
  const [client] = useState(() => new QueryClient());
  const [drafts] = useState(() => new Map<string, string>());
  const changes = useMemo(() => createChanges(client), [client]);
  useEffect(() => {
    if (!foreground || foreground.aborted) return;
    const closed = new AbortController();
    const signal = AbortSignal.any([foreground, closed.signal]);
    const scoped = foregroundRequest(request, signal);
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    async function listen() {
      try {
        await watchHostChanges(scoped, signal, (event) => {
          delay = 1000;
          changes.publish(event);
        });
      } catch {
        // The next connection and the safety refresh read current data.
      }
      if (signal.aborted) return;
      retry = setTimeout(() => { void listen(); }, delay);
      delay = Math.min(delay * 2, 30_000);
    }
    void listen();
    const poll = setInterval(changes.refreshWaiting, SAFETY_POLL_MS);
    const clear = () => { clearTimeout(retry); clearInterval(poll); };
    signal.addEventListener("abort", clear, { once: true });
    return () => closed.abort();
  }, [changes, foreground, request]);

  return <QueryClientProvider client={client}>
    <ChangeContext.Provider value={changes}>
      <DraftContext.Provider value={drafts}>{children}</DraftContext.Provider>
    </ChangeContext.Provider>
  </QueryClientProvider>;
}
