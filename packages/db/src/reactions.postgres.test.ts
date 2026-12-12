import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { and, eq } from "drizzle-orm";
import { createDb, type DatabaseHandle } from "./client.ts";
import { createBot } from "./repos/bots.ts";
import { deleteMessagesByIds } from "./repos/messages.ts";
import {
  type ReactionTarget,
  addReaction,
  listReactionCounts,
  removeReaction,
} from "./repos/reactions.ts";
import { archiveThread, createThread } from "./repos/threads.ts";
import { deleteUsersByIds } from "./repos/users.ts";
import { messageReactions, messages, users } from "./schema.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
const runTag = `${process.pid}-${Date.now()}`;
const THUMBS_UP = "\u{1F44D}";
const HEART = "\u2764\uFE0F";
const PARTY = "\u{1F389}";

async function rejection(operation: Promise<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await operation;
  } catch (error) {
    const cause = (error as { cause?: unknown }).cause ?? error;
    const { code, constraint_name } = cause as { code?: string; constraint_name?: string };
    return { code, constraint: constraint_name };
  }
  throw new Error("expected the database to reject the statement");
}

describe.skipIf(!enabled)("message reactions repo", () => {
  let handle: DatabaseHandle;
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  let botA: string;
  let botB: string;

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values([
      { id: userA, email: `reactions-a-${runTag}@example.com` },
      { id: userB, email: `reactions-b-${runTag}@example.com` },
    ]);
    botA = (await createBot(handle.db, { userId: userA, name: "A" })).id;
    botB = (await createBot(handle.db, { userId: userB, name: "B" })).id;
  });

  afterAll(async () => {
    if (!handle) return;
    await deleteUsersByIds(handle.db, [userA, userB]);
    await handle.close();
  });

  async function threadWith(userId: string, botId: string, messageIds: string[]): Promise<string> {
    const thread = await createThread(handle.db, { userId, botId });
    for (const id of messageIds) {
      await handle.db
        .insert(messages)
        .values({ id, threadId: thread.id, role: "user", content: { text: id } });
    }
    return thread.id;
  }

  async function rows(threadId: string) {
    return handle.db
      .select({
        messageId: messageReactions.messageId,
        userId: messageReactions.userId,
        emoji: messageReactions.emoji,
      })
      .from(messageReactions)
      .where(eq(messageReactions.threadId, threadId))
      .orderBy(messageReactions.messageId, messageReactions.emoji);
  }

  test("add and remove are idempotent; counts say whether the user reacted", async () => {
    const threadId = await threadWith(userA, botA, ["m1", "m2"]);
    const target: ReactionTarget = { userId: userA, threadId, messageId: "m1", emoji: THUMBS_UP };

    expect(await addReaction(handle.db, target)).toBe("ok");
    expect(await addReaction(handle.db, target)).toBe("ok");
    expect(await addReaction(handle.db, { ...target, emoji: HEART })).toBe("ok");
    expect(await addReaction(handle.db, { ...target, messageId: "m2", emoji: PARTY })).toBe("ok");

    expect(await listReactionCounts(handle.db, { userId: userA, threadId })).toEqual([
      { messageId: "m1", emoji: THUMBS_UP, count: 1, reacted: true },
      { messageId: "m1", emoji: HEART, count: 1, reacted: true },
      { messageId: "m2", emoji: PARTY, count: 1, reacted: true },
    ]);
    expect(
      await listReactionCounts(handle.db, { userId: userA, threadId, messageId: "m2" }),
    ).toEqual([{ messageId: "m2", emoji: PARTY, count: 1, reacted: true }]);

    expect(await removeReaction(handle.db, target)).toBe("ok");
    expect(await removeReaction(handle.db, target)).toBe("ok");
    expect(await rows(threadId)).toEqual([
      { messageId: "m1", userId: userA, emoji: HEART },
      { messageId: "m2", userId: userA, emoji: PARTY },
    ]);
  });

  test("counts include other reactors without marking them as the user's", async () => {
    const threadId = await threadWith(userA, botA, ["m1"]);
    await addReaction(handle.db, { userId: userA, threadId, messageId: "m1", emoji: THUMBS_UP });
    // Not reachable through the API (the thread is A's), but the table allows other reactors.
    await handle.db
      .insert(messageReactions)
      .values([
        { threadId, messageId: "m1", userId: userB, emoji: THUMBS_UP },
        { threadId, messageId: "m1", userId: userB, emoji: PARTY },
      ]);

    expect(await listReactionCounts(handle.db, { userId: userA, threadId })).toEqual([
      { messageId: "m1", emoji: THUMBS_UP, count: 2, reacted: true },
      { messageId: "m1", emoji: PARTY, count: 1, reacted: false },
    ]);
  });

  test("another user can neither react to, unreact on, nor read reactions of a thread", async () => {
    const threadId = await threadWith(userA, botA, ["m1"]);
    await addReaction(handle.db, { userId: userA, threadId, messageId: "m1", emoji: HEART });
    const asB: ReactionTarget = { userId: userB, threadId, messageId: "m1", emoji: HEART };

    expect(await addReaction(handle.db, asB)).toBe("not_found");
    expect(await addReaction(handle.db, { ...asB, emoji: PARTY })).toBe("not_found");
    expect(await removeReaction(handle.db, asB)).toBe("not_found");
    expect(await listReactionCounts(handle.db, { userId: userB, threadId })).toEqual([]);
    expect(await rows(threadId)).toEqual([{ messageId: "m1", userId: userA, emoji: HEART }]);
  });

  test("the same message id in two threads are two messages", async () => {
    const shared = "same-id";
    const first = await threadWith(userA, botA, [shared]);
    const second = await threadWith(userA, botA, [shared]);
    const ofB = await threadWith(userB, botB, [shared]);

    await addReaction(handle.db, { userId: userA, threadId: first, messageId: shared, emoji: HEART });
    await addReaction(handle.db, { userId: userB, threadId: ofB, messageId: shared, emoji: PARTY });

    expect(await listReactionCounts(handle.db, { userId: userA, threadId: second })).toEqual([]);
    // Removing in the second thread leaves the first one alone.
    await removeReaction(handle.db, { userId: userA, threadId: second, messageId: shared, emoji: HEART });
    expect(await rows(first)).toEqual([{ messageId: shared, userId: userA, emoji: HEART }]);
    // B cannot reach A's message by naming B's own thread, nor A's thread by naming the id.
    expect(
      await addReaction(handle.db, { userId: userB, threadId: first, messageId: shared, emoji: PARTY }),
    ).toBe("not_found");
    expect(await rows(ofB)).toEqual([{ messageId: shared, userId: userB, emoji: PARTY }]);
  });

  test("unknown messages and threads are not found", async () => {
    const threadId = await threadWith(userA, botA, ["m1"]);
    expect(
      await addReaction(handle.db, { userId: userA, threadId, messageId: "nope", emoji: HEART }),
    ).toBe("not_found");
    expect(
      await addReaction(handle.db, {
        userId: userA,
        threadId: crypto.randomUUID(),
        messageId: "m1",
        emoji: HEART,
      }),
    ).toBe("not_found");
    expect(await rows(threadId)).toEqual([]);
  });

  test("an archived thread keeps its reactions readable and takes no changes", async () => {
    const threadId = await threadWith(userA, botA, ["m1"]);
    const target: ReactionTarget = { userId: userA, threadId, messageId: "m1", emoji: HEART };
    await addReaction(handle.db, target);
    await archiveThread(handle.db, { threadId, userId: userA });

    expect(await addReaction(handle.db, { ...target, emoji: PARTY })).toBe("thread_archived");
    expect(await removeReaction(handle.db, target)).toBe("thread_archived");
    expect(await listReactionCounts(handle.db, { userId: userA, threadId })).toEqual([
      { messageId: "m1", emoji: HEART, count: 1, reacted: true },
    ]);
  });

  test("the database refuses a reaction on a message of another thread", async () => {
    const withMessage = await threadWith(userA, botA, ["only-here"]);
    const without = await threadWith(userA, botA, []);

    expect(
      await rejection(
        handle.db
          .insert(messageReactions)
          .values({ threadId: without, messageId: "only-here", userId: userA, emoji: HEART }),
      ),
    ).toEqual({ code: "23503", constraint: "message_reactions_message_id_thread_id_fk" });
    expect(await rows(withMessage)).toEqual([]);
  });

  test("deleting a message or the reacting user deletes their reactions", async () => {
    const threadId = await threadWith(userA, botA, ["m1", "m2"]);
    const reactor = crypto.randomUUID();
    await handle.db.insert(users).values({ id: reactor, email: `reactor-${runTag}@example.com` });
    await addReaction(handle.db, { userId: userA, threadId, messageId: "m1", emoji: HEART });
    await addReaction(handle.db, { userId: userA, threadId, messageId: "m2", emoji: HEART });
    await handle.db
      .insert(messageReactions)
      .values({ threadId, messageId: "m2", userId: reactor, emoji: PARTY });

    await deleteMessagesByIds(handle.db, { threadId, ids: ["m1"] });
    await deleteUsersByIds(handle.db, [reactor]);

    expect(await rows(threadId)).toEqual([{ messageId: "m2", userId: userA, emoji: HEART }]);
    const [m2] = await handle.db
      .select()
      .from(messages)
      .where(and(eq(messages.threadId, threadId), eq(messages.id, "m2")));
    expect(m2).toBeDefined();
  });
});
