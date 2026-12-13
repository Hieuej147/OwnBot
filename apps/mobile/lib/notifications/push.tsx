import { ExpoPushTokenSchema, MobilePushRegistrationSchema, MobilePushStatusSchema } from "@ownbot/contracts";
import Constants, { ExecutionEnvironment } from "expo-constants";
import * as Notifications from "expo-notifications";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Platform } from "react-native";
import { foregroundRequest, type HostRequest } from "../api/host";
import type { Session } from "../session/session";
import { notificationThread } from "./link";

const TOKEN_PATH = "/api/me/devices/current/push-token";
const EXPO_TOKEN_URL = "https://exp.host/--/api/v2/push/getExpoPushToken";
const config = Constants.expoConfig?.extra?.ownbotPush;
const projectId = typeof config?.projectId === "string" ? config.projectId : undefined;
const supported = Constants.executionEnvironment !== ExecutionEnvironment.StoreClient && !!projectId
  && ((Platform.OS === "android" && config.android === true) || (Platform.OS === "ios" && config.ios === true));

type PushStatus = { request: HostRequest; enabled: boolean; registrationId: string | null };
type PushState = {
  registered: boolean;
  unavailable: boolean;
  busy: boolean;
  detail: string;
  error: string;
  change: (enabled: boolean) => void;
};

const PushContext = createContext<PushState | undefined>(undefined);

export function useMobilePush() {
  const push = useContext(PushContext);
  if (!push) throw new Error("Notification settings need the mobile push provider.");
  return push;
}

async function readStatus(request: HostRequest, signal: AbortSignal) {
  const response = await foregroundRequest(request, signal)(TOKEN_PATH);
  if (!response.ok) throw new Error("Could not check notification settings.");
  return MobilePushStatusSchema.parse(await response.json());
}

export function MobilePushProvider({ session, openThreadId, onOpen, children }: {
  session?: Session | undefined;
  openThreadId?: string | undefined;
  onOpen: (threadId: string) => void;
  children: ReactNode;
}) {
  const [status, setStatus] = useState<PushStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = session?.request;
  const foreground = session?.foreground;
  const current = status?.request === request ? status : undefined;
  const registrationId = current?.registrationId;
  const latest = useRef({ request, foreground, registrationId, openThreadId });
  const checkedAt = useRef(0);
  const lastRequest = useRef<HostRequest | undefined>(undefined);
  const finishSetup = useRef(false);
  const asked = useRef<HostRequest | undefined>(undefined);
  const lastResponse = Notifications.useLastNotificationResponse();

  useLayoutEffect(() => { latest.current = { request, foreground, registrationId, openThreadId }; }, [request, foreground, registrationId, openThreadId]);

  useEffect(() => {
    if (!supported || !request || !foreground) return;
    if (lastRequest.current === request && Date.now() - checkedAt.current < 60_000) return;
    const cancelled = new AbortController();
    const signal = AbortSignal.any([foreground, cancelled.signal]);
    lastRequest.current = request;
    checkedAt.current = Date.now();
    void readStatus(request, signal).then((value) => {
      if (!signal.aborted && latest.current.request === request) {
        setStatus({ ...value, request });
        setError("");
      }
    }).catch(() => {
      if (!signal.aborted && latest.current.request === request) setError("Could not check notification settings.");
    });
    return () => { if (!foreground.aborted) checkedAt.current = 0; cancelled.abort(); };
  }, [request, foreground]);

  useEffect(() => {
    if (!supported) return;
    Notifications.setNotificationHandler({
      async handleNotification({ request: { content } }) {
        const active = latest.current;
        const threadId = notificationThread(content.data, content.categoryIdentifier, active.registrationId);
        const show = !!threadId && threadId !== active.openThreadId;
        return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: false, shouldSetBadge: false };
      },
    });
    return () => Notifications.setNotificationHandler(null);
  }, []);

  useEffect(() => {
    if (!supported || !lastResponse || !foreground || foreground.aborted || !current) return;
    Notifications.clearLastNotificationResponse();
    const { content } = lastResponse.notification.request;
    const threadId = notificationThread(content.data, content.categoryIdentifier, registrationId);
    if (threadId && lastResponse.actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER) onOpen(threadId);
  }, [current, foreground, lastResponse, onOpen, registrationId]);

  async function change(enabled: boolean) {
    if (!supported || !request || !foreground || foreground.aborted || busy) return;
    setBusy(true);
    setError("");
    try {
      if (enabled) {
        const hostStatus = await readStatus(request, foreground);
        if (foreground.aborted) return;
        if (!hostStatus.enabled) {
          setStatus({ ...hostStatus, request });
          return;
        }
        if (Platform.OS === "android") await Notifications.setNotificationChannelAsync("ownbot", {
          name: "OwnBot notifications", importance: Notifications.AndroidImportance.HIGH,
        });
        if (foreground.aborted) return;
        const permissions = await Notifications.getPermissionsAsync();
        if (foreground.aborted) return;
        if (!permissions.granted && !(await Notifications.requestPermissionsAsync()).granted) {
          if (latest.current.request === request) setError("Allow notifications in your device settings to turn them on.");
          return;
        }
        const active = latest.current;
        if (active.request !== request || !active.foreground || active.foreground.aborted) {
          // Android pauses the app behind its permission prompt. Finish when the app is active again.
          finishSetup.current = active.request === request;
          return;
        }
        const { data } = await Notifications.getExpoPushTokenAsync({ projectId, url: EXPO_TOKEN_URL });
        if (active.foreground.aborted || latest.current.request !== request) return;
        const response = await foregroundRequest(request, active.foreground)(TOKEN_PATH, {
          method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: ExpoPushTokenSchema.parse(data) }),
        });
        if (!response.ok) throw new Error("Push registration failed.");
        const saved = MobilePushRegistrationSchema.parse(await response.json());
        if (latest.current.request === request) setStatus({ ...saved, request, enabled: true });
      } else {
        const response = await foregroundRequest(request, foreground)(TOKEN_PATH, { method: "DELETE" });
        if (response.status !== 204) throw new Error("Push removal failed.");
        if (latest.current.request === request) setStatus({ request, enabled: true, registrationId: null });
      }
    } catch {
      if (latest.current.request === request && !foreground.aborted) setError("Could not change notification settings. Try again.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!foreground || foreground.aborted || busy || !current?.enabled || current.registrationId) return;
    if (finishSetup.current) {
      finishSetup.current = false;
      void change(true);
      return;
    }
    if (asked.current === current.request) return;
    asked.current = current.request;
    // Ask once after sign-in. Later changes are made in Settings.
    void Notifications.getPermissionsAsync().then(({ status: permission }) => {
      if (permission === Notifications.PermissionStatus.UNDETERMINED && !foreground.aborted) void change(true);
    }).catch(() => undefined);
  }, [busy, current, foreground]);

  const detail = !supported ? "This build has no push support."
    : current?.enabled === false ? "This host has push notifications turned off."
    : "Get an alert when a bot needs an answer or a reply or routine ends.";
  return <PushContext.Provider value={{ registered: !!registrationId, unavailable: !supported || current?.enabled === false || !foreground, busy, detail, error, change }}>
    {children}
  </PushContext.Provider>;
}
