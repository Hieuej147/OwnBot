import { BotIdSchema, BotOverviewSchema, BotsResponseSchema, ThreadIdSchema, ThreadPageSchema, ThreadRecordSchema, ThreadResponseSchema,
  ThreadReadPositionSchema, ThreadReadStateBodySchema, type ThreadPage, type ThreadReadStateBody, type ThreadRecord } from "@ownbot/contracts";
import { z } from "zod";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type { HostRequest } from "../api/host";
import { hostEmpty, hostJson, jsonInit } from "../api/json";

export const mobileBotsKey = ["mobile", "bots"] as const;
export const mobileChatsKey = ["mobile", "chats"] as const;

const inboxBotSchema = BotOverviewSchema.pick({ id: true, name: true, avatar: true, color: true, activity: true, archivedAt: true, pinned: true, unreadChats: true })
  .extend({
    id: BotIdSchema,
    // Older saved inboxes omit these fields. Retain only the runtime kind in inbox data.
    pinned: z.boolean().default(false),
    pendingApprovals: z.number().default(0),
    lastActivityAt: z.string().nullable().default(null),
    runtime: z.object({ kind: z.enum(["cli", "agui_remote"]) }).optional(),
  });
export const inboxThreadSchema = ThreadRecordSchema.extend({ id: ThreadIdSchema, botId: BotIdSchema });
export const inboxSchema = z.object({
  bots: z.array(inboxBotSchema), threads: z.array(inboxThreadSchema),
  syncedAt: ThreadPageSchema.shape.syncedAt,
  nextCursor: ThreadIdSchema.nullable().optional(),
});
export type Inbox = z.infer<typeof inboxSchema>;

export async function listBots(request: HostRequest, signal: AbortSignal): Promise<Inbox["bots"]> {
  const { bots } = await hostJson(request, "/api/bots", BotsResponseSchema, { signal });
  return z.array(inboxBotSchema).parse(bots).filter((bot) => !bot.archivedAt);
}

export function listChats(request: HostRequest, signal: AbortSignal, cursor?: string, changedSince?: string): Promise<ThreadPage> {
  const query = new URLSearchParams();
  if (cursor) query.set("cursor", ThreadIdSchema.parse(cursor));
  if (changedSince) query.set("changedSince", changedSince);
  const schema = ThreadPageSchema.extend({ threads: z.array(inboxThreadSchema), nextCursor: ThreadIdSchema.nullable() });
  return hostJson(request, `/api/threads${query.size ? `?${query}` : ""}`, schema, { signal });
}

export async function getChat(request: HostRequest, threadId: string, signal: AbortSignal): Promise<ThreadRecord> {
  const id = ThreadIdSchema.parse(threadId);
  const { thread } = await hostJson(request, `/api/threads/${id}`, ThreadResponseSchema, { signal });
  if (thread.id !== id) throw new Error("OwnBot returned the wrong chat.");
  return inboxThreadSchema.parse(thread);
}

export async function createChat(request: HostRequest, botId: string, signal: AbortSignal): Promise<ThreadRecord> {
  const id = BotIdSchema.parse(botId);
  const { thread } = await hostJson(request, `/api/bots/${id}/threads`, ThreadResponseSchema, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal,
  });
  if (thread.botId !== id) throw new Error("OwnBot returned a chat for another bot.");
  return inboxThreadSchema.parse(thread);
}

export async function renameChat(request: HostRequest, threadId: string, title: string): Promise<ThreadRecord> {
  return (await hostJson(request, `/api/threads/${ThreadIdSchema.parse(threadId)}`, ThreadResponseSchema, jsonInit("PATCH", { title }))).thread;
}

export function updateChatReadState(request: HostRequest, threadId: string, action: ThreadReadStateBody, signal: AbortSignal) {
  return hostJson(request, `/api/threads/${ThreadIdSchema.parse(threadId)}/read-state`, ThreadReadPositionSchema,
    jsonInit("POST", ThreadReadStateBodySchema.parse(action), signal));
}

export function cacheChatUnread(client: QueryClient, id: string, unread: boolean) {
  client.setQueryData<ThreadRecord>(["mobile", "chat", id], (thread) => thread && { ...thread, unread });
  client.setQueryData<InfiniteData<ThreadPage>>(mobileChatsKey, (data) => data && ({
    ...data, pages: data.pages.map((page) => ({
      ...page, threads: page.threads.map((thread) => thread.id === id ? { ...thread, unread } : thread),
    })),
  }));
}

/** The chat leaves the list. The host keeps its history. */
export function archiveChat(request: HostRequest, threadId: string) {
  return hostEmpty(request, `/api/threads/${ThreadIdSchema.parse(threadId)}`, { method: "DELETE" });
}

/** A bot's main chat, created on first use. */
export async function openInbox(request: HostRequest, botId: string, signal: AbortSignal): Promise<ThreadRecord> {
  const { thread } = await hostJson(request, `/api/bots/${BotIdSchema.parse(botId)}/threads/inbox`, ThreadResponseSchema, { method: "POST", signal });
  return inboxThreadSchema.parse(thread);
}

export function orderedChats(threads: readonly ThreadRecord[]) {
  const seen = new Set<string>();
  return threads.filter((thread) => {
    if (thread.archivedAt || seen.has(thread.id)) return false;
    seen.add(thread.id);
    return true;
  }).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id));
}

/** Groups take their place among the chats by when they last changed. */
export function inboxRows<Row extends { thread: ThreadRecord }, Group extends { id: string; name: string; updatedAt: string }>(
  chats: readonly Row[], groups: readonly Group[], search: string,
): ({ key: string; updatedAt: string; chat: Row } | { key: string; updatedAt: string; group: Group })[] {
  const query = search.trim().toLowerCase();
  const rows = [
    ...chats.map((chat) => ({ key: chat.thread.id, updatedAt: chat.thread.updatedAt, chat })),
    ...groups.filter(({ name }) => name.toLowerCase().includes(query)).map((group) => ({ key: group.id, updatedAt: group.updatedAt, group })),
  ];
  return rows.sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
}

export function chatRows({ threads, bots }: Inbox, search: string) {
  const query = search.trim().toLowerCase();
  const byId = new Map(bots.map((bot) => [bot.id, bot]));
  return orderedChats(threads).flatMap((thread) => {
    const bot = byId.get(thread.botId);
    const title = thread.title || "New chat";
    if (query && !title.toLowerCase().includes(query) && !bot?.name.toLowerCase().includes(query)) return [];
    return [{ thread, bot, title }];
  });
}
