import { ChannelIdSchema, ThreadIdSchema, MobilePushDataSchema, type MobilePushData } from "@ownbot/contracts";
import { parseChatLink } from "../inbox/chat-link";
import type { Change } from "../api/changes";

export type NotificationTarget = { threadId: string } | { groupId: string } | { taskId: string };

export function notificationTarget(data: MobilePushData): NotificationTarget {
  if (data.taskId) return { taskId: data.taskId };
  return data.groupId ? { groupId: data.groupId } : { threadId: data.threadId };
}

export function notificationThread(data: unknown, category: string | null, registrationId: string | null | undefined) {
  if (!registrationId || category !== registrationId) return undefined;
  return MobilePushDataSchema.safeParse(data).data;
}

export function openNotificationTarget(path: string): NotificationTarget | undefined {
  const task = ThreadIdSchema.safeParse(/^\/tasks\/([^/]+)$/.exec(path)?.[1]);
  if (task.success) return { taskId: task.data.toLowerCase() };
  const group = ChannelIdSchema.safeParse(/^\/group\/([^/]+)$/.exec(path)?.[1]);
  if (group.success) return { groupId: group.data.toLowerCase() };
  const threadId = parseChatLink(path);
  return threadId ? { threadId } : undefined;
}

/**
 * The change that refreshes the screen a tapped alert points to when that screen is already shown: opening it
 * again is a no-op for navigation, so the alert's news would otherwise wait for the change feed.
 */
export function shownTargetChange(target: NotificationTarget, shown: NotificationTarget | undefined): Change | undefined {
  if (!shown) return undefined;
  if ("taskId" in target) return "taskId" in shown && shown.taskId === target.taskId ? { topic: "tasks" } : undefined;
  if ("groupId" in target) return "groupId" in shown && shown.groupId === target.groupId ? { topic: "channel", id: target.groupId } : undefined;
  return "threadId" in shown && shown.threadId === target.threadId ? { topic: "thread", id: target.threadId } : undefined;
}

export function matchesNotificationTarget(data: MobilePushData, target: NotificationTarget | undefined): boolean {
  if (!target) return false;
  if ("taskId" in target) return data.taskId === target.taskId;
  if (data.taskId) return false;
  return "groupId" in target ? data.groupId === target.groupId : !data.groupId && data.threadId === target.threadId;
}

export function groupAlertRead(position: { readSeq: number; seq: number }, messageSeq?: number): boolean {
  return position.readSeq > 0 && position.readSeq >= (messageSeq ?? position.seq);
}
