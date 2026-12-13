import { queryKeys } from "@ownbot/client-core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fetch as expoFetch } from "expo/fetch";
import * as SecureStore from "expo-secure-store";
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { createChangeFeed, type ChangeFeed } from "../api/changes";
import { useForeground } from "../api/use-foreground";
import { mobileBotsKey, mobileChatsKey } from "../inbox/inbox";
import { clearSavedChats, savedChatsFor } from "../saved/files";
import type { SavedChats } from "../saved/saved-chats";
import { createSessionController, SessionProvider } from "./session";
import { createMobileAttachmentDrafts } from "../files/chat-upload-store";

const storageKey = "ownbot.device-session.v1";
const storeOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
type Controller = ReturnType<typeof createSessionController>;
type AuthValue = { state: ReturnType<Controller["getState"]>; connect: Controller["connect"]; foreground?: AbortSignal };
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
    transport: expoFetch, development: __DEV__,
    read: () => SecureStore.getItemAsync(storageKey, storeOptions),
    write: (value) => SecureStore.setItemAsync(storageKey, value, storeOptions),
    erase: () => SecureStore.deleteItemAsync(storageKey, storeOptions),
    clearData: async () => { client.clear(); await clearSavedChats(); },
  }));
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const foreground = useForeground();
  useEffect(() => { controller.setForeground(foreground); }, [controller, foreground]);
  const session = state.status === "signed-in" ? state.session : undefined;
  const lifetime = state.status === "signed-in" ? state.lifetime : undefined;
  const origin = session?.origin;
  const userId = session?.userId;
  const services = useMemo(() => origin && userId && lifetime ? {
    changes: createChangeFeed(), saved: savedChatsFor(origin, userId, lifetime), drafts: new Map<string, string>(),
    attachmentDrafts: createMobileAttachmentDrafts(), lifetime,
  } : null, [origin, userId, lifetime]);
  const request = session?.request;
  const active = session?.foreground;
  useEffect(() => services?.changes.subscribe((change) => {
    if (change.topic === "thread" || change.topic === "bots" || change.topic === "ready") {
      void client.invalidateQueries({ queryKey: mobileChatsKey, refetchType: "none" });
      void client.invalidateQueries({ queryKey: mobileBotsKey, refetchType: "none" });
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
    if (services && request && active) return services.changes.start(request, AbortSignal.any([active, services.lifetime]));
  }, [active, request, services]);

  return (
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={{ state, connect: controller.connect, foreground }}>
        <SessionProvider value={session}>
          <ServicesContext.Provider value={services}>{children}</ServicesContext.Provider>
        </SessionProvider>
      </AuthContext.Provider>
    </QueryClientProvider>
  );
}
