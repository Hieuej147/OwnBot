import { MOBILE_PUSH_CHANNELS, type MobilePushData } from "@ownbot/contracts";
import { hostTransport } from "../api/transport";
import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import { AppState, Platform } from "react-native";
import { createHostRequest } from "../api/host";
import { deviceSessionStorage } from "../session/device-session-storage";
import { parseStoredSession } from "../session/session";
import { prepareAndroidChannels } from "./android-channels";
import { readAndroidRegistration } from "./android-registration";
import { resolveHeadlessContent } from "./content";
import { parseAndroidHeadlessPush } from "./headless-payload";
import { syncBadge } from "./set-badge";

const taskName = "ownbot.android-notifications.v1";
export const ANDROID_TASK_PREFIX = "ownbot-headless:";
let setup: Promise<boolean> | undefined;
let allowsAlert: ((data: MobilePushData, registrationId: string) => boolean) | undefined;

export function setAndroidNotificationGate(gate: typeof allowsAlert) {
  allowsAlert = gate;
}

export function ensureAndroidNotificationTask() {
  if (Platform.OS !== "android") return Promise.resolve(false);
  setup ??= (async () => {
    if (!await TaskManager.isAvailableAsync()) return false;
    if (!await TaskManager.isTaskRegisteredAsync(taskName)) await Notifications.registerTaskAsync(taskName);
    return TaskManager.isTaskRegisteredAsync(taskName);
  })().catch(() => false).then((registered) => {
    if (!registered) setup = undefined;
    return registered;
  });
  return setup;
}

if (Platform.OS === "android") {
  TaskManager.defineTask<Notifications.NotificationTaskPayload>(taskName, async ({ data: payload, error, executionInfo }) => {
    if (error) return;
    const parsed = parseAndroidHeadlessPush(payload);
    if (!parsed) return;
    const { registrationId, ...data } = parsed;
    const canShow = () => allowsAlert?.(data, registrationId) ?? true;
    const registered = async () => await readAndroidRegistration() === registrationId;
    try {
      if (!await registered()) return;
      try {
        if (!canShow()) return;
        await prepareAndroidChannels();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4_000);
        const content = await resolveHeadlessContent(async () => {
          const saved = await deviceSessionStorage.read();
          if (!saved) return;
          const session = parseStoredSession(saved, __DEV__);
          return createHostRequest(session.origin, session.key, hostTransport);
        }, data, controller.signal).finally(() => clearTimeout(timer));
        if (!await registered() || !canShow()) return;
        const id = await Notifications.scheduleNotificationAsync({
          identifier: `${ANDROID_TASK_PREFIX}${executionInfo.eventId}`,
          content: { ...content, data, categoryIdentifier: registrationId,
            threadIdentifier: data.groupId ?? data.threadId },
          trigger: { channelId: MOBILE_PUSH_CHANNELS[data.kind] },
        });
        if (!await registered().catch(() => false) || !canShow()) await Notifications.dismissNotificationAsync(id);
      } finally {
        if (data.unreadCount !== undefined) {
          await syncBadge(data.unreadCount, async () => await registered() && AppState.currentState !== "active");
        }
      }
    } catch { /* A missing registration or unavailable notification service leaves nothing to present. */ }
  });
  void ensureAndroidNotificationTask();
}
