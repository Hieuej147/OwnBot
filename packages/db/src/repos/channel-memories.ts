import { and, asc, count, eq } from "drizzle-orm";
import { CHANNEL_MEMORY_LIMIT } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { channelBotThreads, channelMemories, channels } from "../schema.ts";
import { lockChannel, publishChannelChange } from "./channels.ts";

export type ChannelMemoryRow = typeof channelMemories.$inferSelect;
type ChannelScope = { userId: string; channelId: string };

/** Resolve the thread's group, locking its setting when a memory write is about to be routed. */
export async function channelMemoryScope(db: Db | DbTransaction, scope: { userId: string; threadId: string }, lock?: "update") {
  const query = db.select({ channelId: channels.id, isolated: channels.isolated }).from(channelBotThreads)
    .innerJoin(channels, and(eq(channels.id, channelBotThreads.channelId), eq(channels.userId, channelBotThreads.userId)))
    .where(and(eq(channelBotThreads.userId, scope.userId), eq(channelBotThreads.threadId, scope.threadId)));
  const [channel] = await (lock ? query.for(lock, { of: channels }) : query);
  return channel;
}

/** The channel's memories, oldest first. */
export function listChannelMemories(db: Db | DbTransaction, scope: ChannelScope): Promise<ChannelMemoryRow[]> {
  return db.select().from(channelMemories)
    .where(and(eq(channelMemories.userId, scope.userId), eq(channelMemories.channelId, scope.channelId)))
    .orderBy(asc(channelMemories.createdAt), asc(channelMemories.id));
}

export type SaveChannelMemoryResult =
  | { status: "saved" | "existing" | "replayed"; memory: ChannelMemoryRow }
  | { status: "not_found" | "channel_archived" | "limit" };

/**
 * Saves one fact for every member (channel_remember, or the person). The same text again keeps the
 * one memory; a retried tool call (same operation id) saves nothing more. A channel keeps at most
 * CHANNEL_MEMORY_LIMIT memories.
 */
export async function saveChannelMemory(db: Db | DbTransaction, input: ChannelScope & { text: string; botId: string | null; operationId?: string }): Promise<SaveChannelMemoryResult> {
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, input.userId, input.channelId);
    if (!channel) return { status: "not_found" };
    const scope = and(eq(channelMemories.userId, input.userId), eq(channelMemories.channelId, channel.id));
    if (input.operationId) {
      const [prior] = await tx.select().from(channelMemories).where(and(scope, eq(channelMemories.operationId, input.operationId)));
      if (prior) return { status: "replayed", memory: prior };
    }
    if (channel.archivedAt) return { status: "channel_archived" };
    const text = input.text.trim();
    const [existing] = await tx.select().from(channelMemories).where(and(scope, eq(channelMemories.text, text)));
    if (existing) return { status: "existing", memory: existing };
    const [{ total } = { total: 0 }] = await tx.select({ total: count() }).from(channelMemories).where(scope);
    if (total >= CHANNEL_MEMORY_LIMIT) return { status: "limit" };
    const [memory] = await tx.insert(channelMemories).values({
      channelId: channel.id, userId: input.userId, text, createdByBotId: input.botId, operationId: input.operationId ?? null,
    }).returning();
    await publishChannelChange(tx, channel);
    return { status: "saved", memory: memory! };
  });
}

/** Resolve one stored memory by text while holding the channel's write lock. */
export async function forgetChannelMemory(db: Db, input: ChannelScope & { text: string }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, input.userId, input.channelId);
    if (!channel) return false;
    const scope = { userId: input.userId, channelId: channel.id };
    const memories = await listChannelMemories(tx, scope);
    const text = input.text.trim();
    const lowercase = text.toLowerCase();
    const match = memories.find((memory) => memory.text === text)
      ?? memories.find((memory) => memory.text.toLowerCase() === lowercase);
    if (!match) return false;

    const [deleted] = await tx.delete(channelMemories).where(and(
      eq(channelMemories.userId, scope.userId), eq(channelMemories.channelId, scope.channelId), eq(channelMemories.id, match.id),
    )).returning({ id: channelMemories.id });
    if (!deleted) return false;
    await publishChannelChange(tx, channel);
    return true;
  });
}

/** Deletes one memory by id from the given channel. False when the channel has no such memory. */
export async function deleteChannelMemory(db: Db | DbTransaction, input: ChannelScope & { memoryId: string }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, input.userId, input.channelId);
    if (!channel) return false;
    const deleted = await tx.delete(channelMemories).where(and(
      eq(channelMemories.userId, input.userId), eq(channelMemories.channelId, channel.id), eq(channelMemories.id, input.memoryId),
    )).returning({ id: channelMemories.id });
    if (deleted.length > 0) await publishChannelChange(tx, channel);
    return deleted.length > 0;
  });
}
