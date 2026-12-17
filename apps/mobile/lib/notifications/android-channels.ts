import { MOBILE_PUSH_CHANNELS } from "@ownbot/contracts";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

let androidChannels: Promise<void> | undefined;
export function prepareAndroidChannels() {
  if (Platform.OS !== "android") return;
  androidChannels ??= (async () => {
    const legacy = await Notifications.getNotificationChannelAsync("ownbot");
    const muted = legacy?.importance === Notifications.AndroidImportance.NONE;
    const { reply: messages, waiting: attention, routine: routines } = MOBILE_PUSH_CHANNELS;
    await Promise.all([
      Notifications.setNotificationChannelAsync(messages, { name: "Messages", importance: muted ? Notifications.AndroidImportance.NONE : Notifications.AndroidImportance.DEFAULT }),
      Notifications.setNotificationChannelAsync(attention, { name: "Needs attention", importance: muted ? Notifications.AndroidImportance.NONE : Notifications.AndroidImportance.HIGH }),
      Notifications.setNotificationChannelAsync(routines, { name: "Routines", importance: muted ? Notifications.AndroidImportance.NONE : Notifications.AndroidImportance.DEFAULT }),
    ]);
    if (legacy) await Notifications.deleteNotificationChannelAsync("ownbot");
  })().catch((error: unknown) => { androidChannels = undefined; throw error; });
  return androidChannels;
}
