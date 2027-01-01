import { taskHasNewActivity } from "@ownbot/client-core";
import { readTask } from "../tasks/api";
import * as Notifications from "expo-notifications";
import { useEffect, useRef } from "react";
import { foregroundRequest } from "../api/host";
import { readGroupMessage, readGroupPosition } from "../groups/api";
import { useUnreadGroupCount } from "../groups/queries";
import { getChat } from "../inbox/inbox";
import { useBots } from "../inbox/use-inbox";
import { useSession, type Session } from "../session/session";
import { useSessionServices } from "../session/session-root";
import { unreadChatCount } from "./badge-count";
import { groupAlertRead, matchesNotificationTarget, notificationTarget, notificationThread, type NotificationTarget } from "./link";
import { syncBadge } from "./set-badge";

export function NotificationBadge() {
  const { foreground } = useSession();
  const { lifetime } = useSessionServices();
  const bots = useBots(true);
  const groups = useUnreadGroupCount();
  const last = useRef({ foreground, bots: 0, groups: 0 });
  useEffect(() => {
    // Wait for the inbox refresh after resuming before writing over a background update.
    if (!foreground || !bots.data || bots.isError || groups.data === undefined || groups.isError) return;
    const botsChanged = bots.dataUpdatedAt !== last.current.bots;
    const groupsChanged = groups.dataUpdatedAt !== last.current.groups;
    if (last.current.foreground !== foreground ? !botsChanged || !groupsChanged : !botsChanged && !groupsChanged) return;
    last.current = { foreground, bots: bots.dataUpdatedAt, groups: groups.dataUpdatedAt };
    void syncBadge(unreadChatCount(bots.data, groups.data), () => !foreground.aborted && !lifetime.aborted);
  }, [bots.data, bots.dataUpdatedAt, bots.isError, groups.data, groups.dataUpdatedAt, groups.isError, foreground, lifetime]);
  return null;
}

async function presented(registrationId: string) {
  return (await Notifications.getPresentedNotificationsAsync()).flatMap(({ request: { identifier, content } }) => {
    const data = notificationThread(content.data, content.categoryIdentifier, registrationId);
    return data ? [{ identifier, data }] : [];
  });
}

export function useDismissReadNotifications(session: Session | undefined, registrationId: string | null | undefined, openTarget: NotificationTarget | undefined) {
  const services = useSessionServices();
  const request = session?.request;
  const foreground = session?.foreground;
  useEffect(() => {
    if (!registrationId || !openTarget || !foreground || !services) return;
    const signal = AbortSignal.any([foreground, services.lifetime]);
    void presented(registrationId).then((rows) => {
      if (signal.aborted) return;
      return Promise.all(rows.filter(({ data }) => matchesNotificationTarget(data, openTarget))
        .map(({ identifier }) => Notifications.dismissNotificationAsync(identifier)));
    }).catch(() => undefined);
  }, [foreground, openTarget, registrationId, services]);

  useEffect(() => {
    if (!registrationId || !request || !foreground || !services) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([foreground, services.lifetime, controller.signal]);
    const read = foregroundRequest(request, signal);
    const registration = registrationId;
    async function reconcile(target?: NotificationTarget) {
      const rows = await presented(registration);
      const batches = new Map<string, typeof rows>();
      for (const row of rows) {
        if (target && !matchesNotificationTarget(row.data, target)) continue;
        const destination = notificationTarget(row.data);
        const key = "taskId" in destination ? `task:${destination.taskId}` : "groupId" in destination ? `group:${destination.groupId}` : `thread:${destination.threadId}`;
        const batch = batches.get(key) ?? [];
        batch.push(row);
        batches.set(key, batch);
      }
      await Promise.allSettled([...batches.values()].map(async (batch) => {
        const { groupId, threadId, taskId } = batch[0]!.data;
        const dismiss = async (id: string) => { if (!signal.aborted) await Notifications.dismissNotificationAsync(id); };
        if (taskId) {
          const { task } = await readTask(read, taskId, signal);
          await Promise.all(batch.filter(({ data }) => !taskHasNewActivity(task) || task.archivedAt ||
            (data.kind === "task_review" && (data.subjectId !== task.latestRunId || task.status !== data.taskStatus)) ||
            (data.kind === "waiting" && task.status !== "needs_input"))
            .map(({ identifier }) => dismiss(identifier)));
          return;
        }
        if (!groupId) {
          const chat = await getChat(read, threadId, signal);
          if (!chat.unread) await Promise.all(batch.map(({ identifier }) => dismiss(identifier)));
          return;
        }
        const position = await readGroupPosition(read, groupId, signal);
        await Promise.allSettled(batch.map(async ({ identifier, data }) => {
          if (groupAlertRead(position)) return dismiss(identifier);
          if (position.readSeq === 0 || !data.groupMessageId) return;
          const message = await readGroupMessage(read, groupId, data.groupMessageId, signal);
          if (groupAlertRead(position, message.seq)) await dismiss(identifier);
        }));
      }));
    }
    const unsubscribe = services.changes.subscribe((change) => {
      if (change.topic === "thread" || change.topic === "thread-read") void reconcile({ threadId: change.id }).catch(() => undefined);
      if (change.topic === "channel" || change.topic === "channel-read") void reconcile({ groupId: change.id }).catch(() => undefined);
      if (change.topic === "ready" || change.topic === "safety" || change.topic === "tasks") void reconcile().catch(() => undefined);
    });
    void reconcile().catch(() => undefined);
    return () => { controller.abort(); unsubscribe(); };
  }, [foreground, registrationId, request, services]);
}
