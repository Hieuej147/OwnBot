import * as Notifications from "expo-notifications";

let badgeWrites = Promise.resolve();

export function syncBadge(count: number, canWrite?: () => boolean | Promise<boolean>) {
  badgeWrites = badgeWrites.then(async () => {
    if (!canWrite || await canWrite()) await Notifications.setBadgeCountAsync(count);
  }).catch(() => undefined);
  return badgeWrites;
}
