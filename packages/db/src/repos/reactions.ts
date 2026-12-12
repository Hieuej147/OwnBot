import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "../client.ts";
import { messageReactions, messages, threads } from "../schema.ts";
import { publishThreadChanges } from "./thread-changes.ts";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface ReactionTarget {
  userId: string;
  threadId: string;
  messageId: string;
  emoji: string;
}

/** "not_found" covers an unknown thread, another user's thread and an unknown message alike. */
export type ReactionChange = "ok" | "not_found" | "thread_archived";

/**
 * Checks that the message exists in a non-archived thread of the user and locks both rows until
 * the transaction ends: FOR SHARE on the thread blocks a concurrent archive, FOR KEY SHARE on the
 * message blocks its deletion.
 */
async function lockTarget(tx: Tx, input: ReactionTarget): Promise<ReactionChange> {
  const [thread] = await tx
    .select({ archivedAt: threads.archivedAt })
    .from(threads)
    .where(and(eq(threads.id, input.threadId), eq(threads.userId, input.userId)))
    .for("share");
  if (!thread) return "not_found";
  if (thread.archivedAt) return "thread_archived";

  const [message] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.threadId, input.threadId), eq(messages.id, input.messageId)))
    .for("key share");
  return message ? "ok" : "not_found";
}

/** Adds the user's reaction; adding it again is a no-op. */
export async function addReaction(db: Db, input: ReactionTarget): Promise<ReactionChange> {
  return db.transaction(async (tx) => {
    const target = await lockTarget(tx, input);
    if (target !== "ok") return target;
    const [row] = await tx
      .insert(messageReactions)
      .values({
        threadId: input.threadId,
        messageId: input.messageId,
        userId: input.userId,
        emoji: input.emoji,
      })
      .onConflictDoNothing().returning({ messageId: messageReactions.messageId });
    if (row) await publishThreadChanges(tx, [input.threadId]);
    return "ok";
  });
}

/** Removes the user's reaction; removing an absent one is a no-op. */
export async function removeReaction(db: Db, input: ReactionTarget): Promise<ReactionChange> {
  return db.transaction(async (tx) => {
    const target = await lockTarget(tx, input);
    if (target !== "ok") return target;
    const [row] = await tx
      .delete(messageReactions)
      .where(
        and(
          eq(messageReactions.threadId, input.threadId),
          eq(messageReactions.messageId, input.messageId),
          eq(messageReactions.userId, input.userId),
          eq(messageReactions.emoji, input.emoji),
        ),
      ).returning({ messageId: messageReactions.messageId });
    if (row) await publishThreadChanges(tx, [input.threadId]);
    return "ok";
  });
}

export interface ReactionCount {
  messageId: string;
  emoji: string;
  count: number;
  /** Whether `userId` is among the reactors. */
  reacted: boolean;
}

/**
 * Reaction counts per message and emoji in one of the user's threads (empty for anyone else's),
 * each emoji in the order it was first used on the message. Pass `messageId` for one message.
 */
export async function listReactionCounts(
  db: Db,
  input: { userId: string; threadId: string; messageId?: string },
): Promise<ReactionCount[]> {
  return db
    .select({
      messageId: messageReactions.messageId,
      emoji: messageReactions.emoji,
      count: sql<number>`count(*)::int`,
      reacted: sql<boolean>`bool_or(${messageReactions.userId} = ${input.userId})`,
    })
    .from(messageReactions)
    .innerJoin(threads, eq(messageReactions.threadId, threads.id))
    .where(
      and(
        eq(messageReactions.threadId, input.threadId),
        eq(threads.userId, input.userId),
        input.messageId === undefined ? undefined : eq(messageReactions.messageId, input.messageId),
      ),
    )
    .groupBy(messageReactions.messageId, messageReactions.emoji)
    .orderBy(
      messageReactions.messageId,
      asc(sql`min(${messageReactions.createdAt})`),
      messageReactions.emoji,
    );
}
