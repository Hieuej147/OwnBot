import { ChannelIdSchema, MobilePushDataSchema, type MobilePushData } from "@ownbot/contracts";
import { parseChatLink } from "../inbox/chat-link";

export type NotificationTarget = { threadId: string } | { groupId: string };

export function notificationTarget(data: MobilePushData): NotificationTarget {
  return data.groupId ? { groupId: data.groupId } : { threadId: data.threadId };
}

export function notificationThread(data: unknown, category: string | null, registrationId: string | null | undefined) {
  if (!registrationId || category !== registrationId) return undefined;
  return MobilePushDataSchema.safeParse(data).data;
}

export function openNotificationTarget(path: string): NotificationTarget | undefined {
  const group = ChannelIdSchema.safeParse(/^\/group\/([^/]+)$/.exec(path)?.[1]);
  if (group.success) return { groupId: group.data.toLowerCase() };
  const threadId = parseChatLink(path);
  return threadId ? { threadId } : undefined;
}

export function matchesNotificationTarget(data: MobilePushData, target: NotificationTarget | undefined): boolean {
  if (!target) return false;
  return "groupId" in target ? data.groupId === target.groupId : !data.groupId && data.threadId === target.threadId;
}

export function groupAlertRead(position: { readSeq: number; seq: number }, messageSeq?: number): boolean {
  return position.readSeq > 0 && position.readSeq >= (messageSeq ?? position.seq);
}
