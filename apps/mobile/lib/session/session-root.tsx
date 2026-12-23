import { queryKeys, taskKeys } from "@ownbot/client-core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { hostTransport } from "../api/transport";
import * as SecureStore from "expo-secure-store";
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { createChangeFeed, type ChangeFeed } from "../api/changes";
import { startChatCatchup } from "../inbox/chat-catchup";
import { useForeground } from "../api/use-foreground";
import { mobileBotsKey, mobileChatsKey } from "../inbox/inbox";
import { clearSavedChats, savedChatsFor } from "../saved/files";
import type { SavedChats } from "../saved/saved-chats";
import { createSessionController, SessionProvider } from "./session";
import { createBrowserSignIn } from "./browser-sign-in";
import { pendingBrowserSignIn } from "./browser-sign-in-link";
import { createMobileAttachmentDrafts } from "../files/chat-upload-store";
import { clearAndroidRegistration } from "../notifications/android-registration";
import { deviceSessionStorage } from "./device-session-storage";

const browserStorageKey = "ownbot.browser-sign-in.v1";
const storeOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
type Controller = ReturnType<typeof createSessionController>;
type BrowserSignIn = ReturnType<typeof createBrowserSignIn>;
type AuthValue = {
  state: ReturnType<Controller["getState"]>; connect: Controller["connect"]; foreground?: AbortSignal;
  browserSignIn: BrowserSignIn; browserState: ReturnType<BrowserSignIn["getState"]>;
};
type Services = { changes: ChangeFeed; saved: SavedChats; drafts: Map<string, string>;
  attachmentDrafts: ReturnType<typeof createMobileAttachmentDrafts>; lifetime: AbortSignal };
const AuthContext = createContext<AuthValue | null>(null);
const ServicesContext = createContext<Services | null>(null);

export function useAuth() { return useContext(AuthContext)!; }
export function useSessionServices() { return useContext(ServicesContext)!; }

export function SessionRoot({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: {
    retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false, networkMode: "always",
  } } }));
  const [controller] = useState(() => createSessionController({
    transport: hostTransport, development: __DEV__,
    ...deviceSessionStorage,
    clearData: async () => { client.clear(); await Promise.all([clearAndroidRegistration(), clearSavedChats()]); },
  }));
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const [browserSignIn] = useState(() => createBrowserSignIn({
    transport: hostTransport, development: __DEV__, connect: controller.connect,
    read: () => SecureStore.getItemAsync(browserStorageKey, storeOptions),
    write: (value) => SecureStore.setItemAsync(browserStorageKey, value, storeOptions),
  }));
  const browserState = useSyncExternalStore(browserSignIn.subscribe, browserSignIn.getState);
  const callback = useSyncExternalStore(pendingBrowserSignIn.subscribe, pendingBrowserSignIn.current);
  const foreground = useForeground();
  useEffect(() => { controller.setForeground(foreground); }, [controller, foreground]);
  useEffect(() => { void browserSignIn.restore(); }, [browserSignIn]);
  useEffect(() => {
    if (!callback || state.status === "loading" || !foreground || foreground.aborted) return;
    const code = pendingBrowserSignIn.take();
    if (code && state.status === "signed-out") void browserSignIn.complete(code, foreground);
  }, [browserSignIn, callback, foreground, state.status]);
  const session = state.status === "signed-in" ? state.session : undefined;
  const lifetime = state.status === "signed-in" ? state.lifetime : undefined;
  const origin = session?.origin;
  useEffect(() => {
    if (!origin) return;
    let current = true;
    void browserSignIn.restore().then(() => {
      const remembered = browserSignIn.getState();
      if (current && (remembered.origin !== origin || remembered.pending)) return browserSignIn.rememberHost(origin);
    }).catch(() => undefined);
    return () => { current = false; };
  }, [browserSignIn, origin]);
  const userId = session?.userId;
  const services = useMemo(() => origin && userId && lifetime ? {
    changes: createChangeFeed(), saved: savedChatsFor(origin, userId, lifetime), drafts: new Map<string, string>(),
    attachmentDrafts: createMobileAttachmentDrafts(), lifetime,
  } : null, [origin, userId, lifetime]);
  const request = session?.request;
  const active = session?.foreground;
  useEffect(() => services?.changes.subscribe((change) => {
    if (change.topic === "chat-catchup") return;
    if (change.topic === "thread" || change.topic === "ready") {
      void client.invalidateQueries({ queryKey: queryKeys.routineCompletions });
    }
    if (change.topic === "thread" || change.topic === "bots" || change.topic === "safety") {
      void client.invalidateQueries({ queryKey: mobileChatsKey }, { cancelRefetch: false });
    }
    if (change.topic === "bots" || change.topic === "chat-sync-fallback" || change.topic === "safety") {
      void client.invalidateQueries({ queryKey: mobileBotsKey }, { cancelRefetch: false });
    }
    if (change.topic === "tasks" || change.topic === "chat-sync-fallback" || change.topic === "safety") {
      void client.invalidateQueries({ queryKey: taskKeys.all });
    }
    if (change.topic === "channel") {
      void client.invalidateQueries({ queryKey: queryKeys.channels, exact: true });
      void client.invalidateQueries({ queryKey: queryKeys.channel(change.id) });
    } else if (change.topic === "ready") void client.invalidateQueries({ queryKey: queryKeys.channels });
    if (change.topic !== "bots") {
      void client.invalidateQueries({ queryKey: queryKeys.approvalInbox });
      void client.invalidateQueries({ queryKey: queryKeys.vaultRequests });
    }
  }), [client, services]);
  useEffect(() => {
    if (!services || !request || !active || active.aborted || services.lifetime.aborted) return;
    const closing = new AbortController();
    const signal = AbortSignal.any([active, services.lifetime, closing.signal]);
    startChatCatchup(client, services.saved, services.changes, request, signal);
    services.changes.start(request, signal);
    return () => closing.abort();
  }, [active, client, request, services]);

  return (
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={{ state, connect: controller.connect, foreground, browserSignIn, browserState }}>
        <SessionProvider value={session}>
          <ServicesContext.Provider value={services}>{children}</ServicesContext.Provider>
        </SessionProvider>
      </AuthContext.Provider>
    </QueryClientProvider>
  );
}
