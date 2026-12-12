import { BotIdSchema, BotOverviewSchema, BotsResponseSchema, ThreadIdSchema, ThreadPageSchema, ThreadRecordSchema, ThreadResponseSchema,
  type ThreadPage, type ThreadRecord } from "@ownbot/contracts";
import { z } from "zod";
import type { HostRequest } from "../api/host";
import { hostJson } from "../api/json";

export const mobileBotsKey = ["mobile", "bots"] as const;
export const mobileChatsKey = ["mobile", "chats"] as const;

const inboxBotSchema = BotOverviewSchema.pick({ id: true, name: true, avatar: true, color: true, activity: true, archivedAt: true })
  .extend({ id: BotIdSchema });
export const inboxThreadSchema = ThreadRecordSchema.extend({ id: ThreadIdSchema, botId: BotIdSchema });
export const inboxSchema = z.object({ bots: z.array(inboxBotSchema), threads: z.array(inboxThreadSchema) });
export type Inbox = z.infer<typeof inboxSchema>;

export async function listBots(request: HostRequest, signal: AbortSignal): Promise<Inbox["bots"]> {
  const { bots } = await hostJson(request, "/api/bots", BotsResponseSchema, { signal });
  return z.array(inboxBotSchema).parse(bots).filter((bot) => !bot.archivedAt);
}

export function listChats(request: HostRequest, signal: AbortSignal, cursor?: string): Promise<ThreadPage> {
  const next = cursor ? `?cursor=${ThreadIdSchema.parse(cursor)}` : "";
  const schema = ThreadPageSchema.extend({ threads: z.array(inboxThreadSchema), nextCursor: ThreadIdSchema.nullable() });
  return hostJson(request, `/api/threads${next}`, schema, { signal });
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

export function orderedChats(threads: readonly ThreadRecord[]) {
  const seen = new Set<string>();
  return threads.filter((thread) => {
    if (thread.archivedAt || seen.has(thread.id)) return false;
    seen.add(thread.id);
    return true;
  }).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id));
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
