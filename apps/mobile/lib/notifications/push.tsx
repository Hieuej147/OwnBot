import { ExpoPushTokenSchema, MOBILE_PUSH_CHANNELS, MobilePushRegistrationSchema, MobilePushSettingsSchema, MobilePushStatusSchema,
  type MobilePushSettings } from "@ownbot/contracts";
import Constants, { ExecutionEnvironment } from "expo-constants";
import * as Notifications from "expo-notifications";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Platform } from "react-native";
import { foregroundRequest, type HostRequest } from "../api/host";
import { hostEmpty, hostJson, jsonInit } from "../api/json";
import type { Session } from "../session/session";
import { prepareAndroidChannels } from "./android-channels";
import { clearAndroidRegistration, saveAndroidRegistration } from "./android-registration";
import { ANDROID_TASK_PREFIX, ensureAndroidNotificationTask, setAndroidNotificationGate } from "./android-task";
import { readNotificationContent } from "./content";
import { NotificationBadge, useDismissReadNotifications } from "./device-effects";
import { matchesNotificationTarget, notificationTarget, notificationThread, type NotificationTarget } from "./link";
import { syncBadge } from "./set-badge";
import { RequestTimeoutError, withTimeout } from "./with-timeout";

const TOKEN_PATH = "/api/me/devices/current/push-token";
const settingsPath = (id: string) => `${TOKEN_PATH}/${id}/settings`;
const LOCAL_PREFIX = "ownbot-rich:";
const PUSH_REQUEST_TIMEOUT_MS = 30_000;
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
  settings: MobilePushSettings | undefined;
  changeKind: (kind: keyof MobilePushSettings, enabled: boolean) => void;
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

export function MobilePushProvider({ session, signedOut, openTarget, onOpen, children }: {
  session?: Session | undefined;
  signedOut: boolean;
  openTarget?: NotificationTarget | undefined;
  onOpen: (target: NotificationTarget) => void;
  children: ReactNode;
}) {
  const [status, setStatus] = useState<PushStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preferences, setPreferences] = useState<{ id: string; values: MobilePushSettings }>();
  const request = session?.request;
  const foreground = session?.foreground;
  const current = status?.request === request ? status : undefined;
  const registrationId = current?.registrationId;
  const settings = preferences && preferences.id === registrationId ? preferences.values : undefined;
  const latest = useRef({ request, foreground, registrationId, openTarget, settings, signedOut });
  const checkedAt = useRef(0);
  const lastRequest = useRef<HostRequest | undefined>(undefined);
  const finishSetup = useRef<HostRequest | undefined>(undefined);
  const changing = useRef(false);
  const asked = useRef<HostRequest | undefined>(undefined);
  const readingSettings = useRef<AbortController | undefined>(undefined);
  const lastResponse = Notifications.useLastNotificationResponse();
  useDismissReadNotifications(session, registrationId, openTarget);

  useLayoutEffect(() => {
    latest.current = { request, foreground, registrationId, openTarget, settings, signedOut };
  }, [request, foreground, registrationId, openTarget, settings, signedOut]);

  useLayoutEffect(() => {
    setAndroidNotificationGate((data, id) => {
      const active = latest.current;
      if (active.signedOut || (active.registrationId !== undefined && active.registrationId !== id)) return false;
      if (!active.foreground || active.foreground.aborted) return true;
      const channel = data.kind && MOBILE_PUSH_CHANNELS[data.kind];
      return (!channel || active.settings?.[channel] !== false) && !matchesNotificationTarget(data, active.openTarget);
    });
    return () => setAndroidNotificationGate(undefined);
  }, []);

  useEffect(() => {
    if (!signedOut) return;
    syncBadge(0);
    void Notifications.dismissAllNotificationsAsync().catch(() => undefined);
    Notifications.clearLastNotificationResponse();
  }, [signedOut]);

  useEffect(() => {
    if (!supported || !request || !foreground) return;
    if (lastRequest.current === request && Date.now() - checkedAt.current < 60_000) return;
    const cancelled = new AbortController();
    const signal = AbortSignal.any([foreground, cancelled.signal]);
    lastRequest.current = request;
    checkedAt.current = Date.now();
    void prepareAndroidChannels()?.catch(() => undefined);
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
    if (!supported || Platform.OS !== "android" || !request || !foreground || !current) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([foreground, controller.signal]);
    const id = current.registrationId;
    void (async () => {
      if (!id) return clearAndroidRegistration(signal);
      const androidHeadless = await ensureAndroidNotificationTask();
      if (androidHeadless) {
        await prepareAndroidChannels();
        await saveAndroidRegistration(id, signal);
      }
      await hostEmpty(foregroundRequest(request, signal), `${TOKEN_PATH}/${id}/delivery`, jsonInit("PATCH", { androidHeadless }));
      if (!androidHeadless) await clearAndroidRegistration(signal);
    })().catch(() => undefined);
    return () => controller.abort();
  }, [current, foreground, request]);

  useEffect(() => {
    if (!request || !foreground || !registrationId) return;
    const cancelled = new AbortController();
    readingSettings.current = cancelled;
    const signal = AbortSignal.any([foreground, cancelled.signal]);
    void hostJson(foregroundRequest(request, signal), settingsPath(registrationId), MobilePushSettingsSchema).then((values) => {
      if (!signal.aborted) setPreferences({ id: registrationId, values });
    }).catch(() => {
      if (!signal.aborted) setError("Could not load notification types.");
    });
    return () => cancelled.abort();
  }, [request, foreground, registrationId]);

  useEffect(() => {
    if (!supported) return;
    Notifications.setNotificationHandler({
      async handleNotification({ request: { identifier, content } }) {
        const active = latest.current;
        const taskLocal = identifier.startsWith(ANDROID_TASK_PREFIX);
        const registration = taskLocal && active.registrationId === undefined ? content.categoryIdentifier : active.registrationId;
        const data = notificationThread(content.data, content.categoryIdentifier, registration);
        const channel = data?.kind && MOBILE_PUSH_CHANNELS[data.kind];
        const behavior = (show: boolean) => ({ shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show && channel === "attention", shouldSetBadge: false });
        function canShow() {
          const now = latest.current;
          return !!data && !now.signedOut && now.request === active.request && now.registrationId === active.registrationId
            && (!channel || now.settings?.[channel] !== false) && !matchesNotificationTarget(data, now.openTarget);
        }
        if (!canShow()) return behavior(false);
        if (Platform.OS !== "android" || !data || !channel || !active.request || !active.foreground ||
          !active.registrationId || !content.body || taskLocal || identifier.startsWith(LOCAL_PREFIX)) return behavior(true);
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(), 1_200);
        const signal = AbortSignal.any([active.foreground, timeout.signal]);
        try {
          const rich = await readNotificationContent(foregroundRequest(active.request, signal), data, content.body, signal);
          if (!canShow()) return behavior(false);
          if (rich && !signal.aborted) {
            const localId = await Notifications.scheduleNotificationAsync({
              identifier: `${LOCAL_PREFIX}${identifier}`,
              content: { ...rich, data, categoryIdentifier: active.registrationId, badge: data.unreadCount,
                threadIdentifier: data.groupId ?? data.threadId },
              trigger: { channelId: channel },
            });
            if (!canShow()) void Notifications.dismissNotificationAsync(localId).catch(() => undefined);
            return behavior(false);
          }
        } catch { /* A failed host read or local schedule leaves the generic alert available. */ }
        finally { clearTimeout(timer); }
        return behavior(canShow());
      },
    });
    return () => Notifications.setNotificationHandler(null);
  }, []);

  useEffect(() => {
    if (!supported || !lastResponse || !foreground || foreground.aborted || !current) return;
    Notifications.clearLastNotificationResponse();
    const { content } = lastResponse.notification.request;
    const data = notificationThread(content.data, content.categoryIdentifier, registrationId);
    if (data && lastResponse.actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER) onOpen(notificationTarget(data));
  }, [current, foreground, lastResponse, onOpen, registrationId]);

  async function change(enabled: boolean) {
    if (!supported || !request || !foreground || foreground.aborted || signedOut || busy || changing.current) return;
    changing.current = true;
    let scope = foreground;
    const isCurrent = () => !latest.current.signedOut && latest.current.request === request;
    setBusy(true);
    setError("");
    try {
      if (enabled) {
        const hostStatus = await withTimeout((signal) => readStatus(request, signal), PUSH_REQUEST_TIMEOUT_MS, scope);
        if (!isCurrent() || scope.aborted) return;
        if (!hostStatus.enabled) {
          setStatus({ ...hostStatus, request });
          return;
        }
        await prepareAndroidChannels();
        if (!isCurrent() || scope.aborted) return;
        const permissions = await Notifications.getPermissionsAsync();
        if (!isCurrent() || scope.aborted) return;
        if (!permissions.granted && !(await Notifications.requestPermissionsAsync()).granted) {
          if (isCurrent()) setError("Allow notifications in your device settings to turn them on.");
          return;
        }
        const active = latest.current;
        if (!isCurrent()) return;
        if (!active.foreground || active.foreground.aborted) {
          // Android pauses the app behind its permission prompt. Finish when the app is active again.
          finishSetup.current = request;
          return;
        }
        scope = active.foreground;
        const { data } = await withTimeout(() => Notifications.getExpoPushTokenAsync({ projectId, url: EXPO_TOKEN_URL }),
          PUSH_REQUEST_TIMEOUT_MS, scope);
        if (!isCurrent() || scope.aborted) return;
        const saved = await withTimeout(async (signal) => {
          const response = await foregroundRequest(request, signal)(TOKEN_PATH, {
            method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: ExpoPushTokenSchema.parse(data) }),
          });
          if (!response.ok) throw new Error("Push registration failed.");
          return MobilePushRegistrationSchema.parse(await response.json());
        }, PUSH_REQUEST_TIMEOUT_MS, scope);
        if (isCurrent() && !scope.aborted) setStatus({ ...saved, request, enabled: true });
      } else {
        await withTimeout(async (signal) => {
          const response = await foregroundRequest(request, signal)(TOKEN_PATH, { method: "DELETE" });
          if (response.status !== 204) throw new Error("Push removal failed.");
        }, PUSH_REQUEST_TIMEOUT_MS, scope);
        if (!isCurrent() || scope.aborted) return;
        setStatus({ request, enabled: true, registrationId: null });
        if (Platform.OS === "android") await clearAndroidRegistration(scope).catch(() => undefined);
      }
    } catch (failure) {
      if (isCurrent() && !scope.aborted) {
        setError(failure instanceof RequestTimeoutError
          ? "Notifications took too long to turn on. Check your connection and try again."
          : "Could not change notification settings. Try again.");
      }
    } finally {
      changing.current = false;
      setBusy(false);
    }
  }

  async function changeKind(kind: keyof MobilePushSettings, enabled: boolean) {
    if (!request || !foreground || foreground.aborted || !registrationId || !settings || busy) return;
    readingSettings.current?.abort();
    setBusy(true);
    setError("");
    try {
      const values = await hostJson(foregroundRequest(request, foreground), settingsPath(registrationId), MobilePushSettingsSchema,
        jsonInit("PATCH", { [kind]: enabled }));
      if (latest.current.request === request && latest.current.registrationId === registrationId) {
        setPreferences({ id: registrationId, values });
      }
    } catch {
      if (latest.current.request === request && !foreground.aborted) setError("Could not change notification settings. Try again.");
    } finally { setBusy(false); }
  }

  useEffect(() => {
    if (!foreground || foreground.aborted || busy || !current?.enabled || current.registrationId) return;
    if (finishSetup.current !== undefined) {
      const resume = finishSetup.current === current.request;
      finishSetup.current = undefined;
      if (resume) {
        void change(true);
        return;
      }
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
  return <PushContext.Provider value={{ registered: !!registrationId, unavailable: !supported || current?.enabled === false || !foreground,
    busy, detail, error, change, settings, changeKind }}>
    {session && <NotificationBadge />}
    {children}
  </PushContext.Provider>;
}
