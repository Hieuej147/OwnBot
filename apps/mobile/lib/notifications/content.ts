import { readTask } from "../tasks/api";
import { plainMentionText, type MobilePushData, type MobilePushKind, type ThreadRecord } from "@ownbot/contracts";
import type { HostRequest } from "../api/host";
import { readChatHistory, type ChatHistorySnapshot } from "../chat/chat-history";
import { readGroup, readGroupMessage } from "../groups/api";
import { getChat, listBots } from "../inbox/inbox";
import { genericPushBody } from "./headless-payload";

export function notificationPreview(markdown: string): string {
  const text = markdown
    .replace(/^\s*(`{3,}|~{3,})[^\n]*\n.*?^\s*\1[ \t]*$/gms, " ")
    .replace(/^ {0,3}(?:#{1,6}\s+|>\s*|(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)/gm, "")
    .replace(/^\s*(?:[-*_]\s*){3,}$/gm, " ")
    .replace(/!?\[([^\]]*)\]\([^\n)]*\)/g, "$1")
    .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/(\*\*|__|~~|\*|_|`+)(\S(?:[^\n]*?\S)?)\1/g, "$2")
    .replace(/\s+/g, " ").trim();
  const characters = Array.from(text);
  return characters.length <= 160 ? text : `${characters.slice(0, 159).join("").trimEnd()}…`;
}

type OnHistory = (thread: ThreadRecord, snapshot: ChatHistorySnapshot) => Promise<unknown>;

export async function readNotificationContent(request: HostRequest, data: MobilePushData, fallback: string, signal: AbortSignal,
  onHistory?: OnHistory) {
  if (data.taskId) {
    const { task } = await readTask(request, data.taskId, signal);
    const current = data.kind === "task_review" ? data.subjectId === task.latestRunId && task.status === data.taskStatus
      : task.status === "needs_input";
    return { title: task.title, body: (current && task.next) || fallback };
  }
  if (data.groupId) {
    const [group, message] = await Promise.all([
      readGroup(request, data.groupId, signal),
      data.groupMessageId ? readGroupMessage(request, data.groupId, data.groupMessageId, signal) : undefined,
    ]);
    let name = message?.author.kind === "bot" ? message.author.name : undefined;
    if (!name) {
      const thread = await getChat(request, data.threadId, signal);
      name = group.members.find(({ botId }) => botId === thread.botId)?.name;
    }
    return { title: name || group.name, subtitle: name ? group.name : undefined,
      body: notificationPreview(plainMentionText(message?.text ?? "")) || fallback };
  }
  const [thread, bots, snapshot] = await Promise.all([
    getChat(request, data.threadId, signal), listBots(request, signal).catch(() => []),
    data.subjectId && data.kind !== "waiting" ? readChatHistory(request, data.threadId, signal) : undefined,
  ]);
  if (snapshot && !signal.aborted) await onHistory?.(thread, snapshot).catch(() => undefined);
  const bot = bots.find(({ id }) => id === thread.botId);
  if (!bot) return;
  const message = snapshot?.history.messages.slice().reverse().find((message) => message.runId === data.subjectId && message.role === "assistant" && message.content.trim());
  return { title: bot.name, body: notificationPreview(message?.content ?? "") || fallback };
}

export async function resolveHeadlessContent(openHost: () => Promise<HostRequest | undefined>,
  data: MobilePushData & { kind: MobilePushKind }, signal: AbortSignal, onHistory?: OnHistory) {
  const body = genericPushBody(data.kind, data.taskStatus);
  try {
    const request = await openHost();
    if (request && !signal.aborted) {
      const content = await readNotificationContent(request, data, body, signal, onHistory);
      if (content && !signal.aborted) return content;
    }
  } catch { /* An expired key or unavailable host still gets the generic alert. */ }
  return { title: "OwnBot", body };
}
