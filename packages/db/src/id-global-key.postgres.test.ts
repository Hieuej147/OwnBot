import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { createDb, type DatabaseHandle, type Db } from "./client.ts";
import { messages, threads, users, type Message } from "./schema.ts";
import { createThread } from "./repos/threads.ts";
import { appendMessages, countMessages, loadMessages } from "./repos/messages.ts";
import { type ProjectRunMessages, appendRunBatch } from "./repos/run-batch.ts";
import { createRun, getRunForUser, transitionRun } from "./repos/runs.ts";
import { IsolationError } from "./scope.ts";
import { seedBot } from "./test-seed.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
const runTag = `${process.pid}-${Date.now()}`;

/** Appends a user message the way the executor does; true when a row was inserted. */
async function appendUserMessage(
  db: Db,
  input: { id: string; threadId: string; userId: string; content: unknown; parentId?: string | null },
): Promise<boolean> {
  const { inserted } = await appendMessages(db, {
    threadId: input.threadId,
    userId: input.userId,
    parentId: input.parentId ?? null,
    messages: [{ id: input.id, role: "user", content: input.content }],
    createdAt: new Date(),
  });
  return inserted.length > 0;
}

describe.skipIf(!enabled)("client-supplied ids must not be global keys", () => {
  let handle: DatabaseHandle;
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  let botA: string;
  let botB: string;

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values([
      { id: userA, email: `id-a-${runTag}@example.com` },
      { id: userB, email: `id-b-${runTag}@example.com` },
    ]);
    botA = (await seedBot(handle.db, { userId: userA })).id;
    botB = (await seedBot(handle.db, { userId: userB })).id;
  });

  afterAll(async () => {
    if (!handle) return;
    await handle.db.delete(users).where(inArray(users.id, [userA, userB]));
    await handle.close();
  });

  async function messageRow(id: string): Promise<Message | undefined> {
    const [row] = await handle.db.select().from(messages).where(eq(messages.id, id)).limit(1);
    return row;
  }

  test("B updating A's message id must not rewrite A's row", async () => {
    const threadA = await createThread(handle.db, { userId: userA, botId: botA });
    const threadB = await createThread(handle.db, { userId: userB, botId: botB });
    const messageId = crypto.randomUUID();

    expect(
      await appendUserMessage(handle.db, {
        id: messageId,
        threadId: threadA.id,
        userId: userA,
        content: { text: "A secret" },
      }),
    ).toBe(true);

    // Streamed content is written by appendRunBatch: a projection naming A's message id
    // ("B overwrite") only reaches messages of the run's own thread written by that run.
    const runB = await createRun(handle.db, { threadId: threadB.id, status: "running" });
    const overwrite: ProjectRunMessages = () => [{ id: messageId, content: { text: "B overwrite" } }];
    const pending = [{ type: "TEXT_MESSAGE_CONTENT", payload: { type: "TEXT_MESSAGE_CONTENT", messageId, delta: "B" } }];
    // B's own thread has no such message.
    expect(
      await appendRunBatch(handle.db, { threadId: threadB.id, userId: userB, runId: runB.id, pending, project: overwrite }),
    ).toMatchObject({ ok: true });
    // A's thread is not B's: the thread lock refuses before any write.
    await expect(
      appendRunBatch(handle.db, { threadId: threadA.id, userId: userB, runId: runB.id, pending, project: overwrite }),
    ).rejects.toBeInstanceOf(IsolationError);

    const aRow = await messageRow(messageId);
    expect(aRow?.threadId).toBe(threadA.id);
    expect(aRow?.content).toEqual({ text: "A secret" });
  });

  test("B's user message colliding with A's id must still be stored in B's thread", async () => {
    const threadA = await createThread(handle.db, { userId: userA, botId: botA });
    const threadB = await createThread(handle.db, { userId: userB, botId: botB });
    const messageId = crypto.randomUUID();

    expect(
      await appendUserMessage(handle.db, {
        id: messageId,
        threadId: threadA.id,
        userId: userA,
        content: { text: "A hello" },
      }),
    ).toBe(true);

    const stored = await appendUserMessage(handle.db, {
      id: messageId,
      threadId: threadB.id,
      userId: userB,
      content: { text: "B hello" },
    });

    expect(stored).toBe(true);
    expect(await countMessages(handle.db, { threadId: threadB.id })).toBe(1);
    const bRows = await loadMessages(handle.db, { threadId: threadB.id, userId: userB });
    expect(bRows).toHaveLength(1);
    expect(bRows[0]?.content).toEqual({ text: "B hello" });
  });

  test("run id collision across threads must not throw and must not touch A's run", async () => {
    const threadA = await createThread(handle.db, { userId: userA, botId: botA });
    const threadB = await createThread(handle.db, { userId: userB, botId: botB });
    const runId = crypto.randomUUID();

    await createRun(handle.db, { id: runId, threadId: threadA.id, status: "running" });

    const runB = await createRun(handle.db, { id: runId, threadId: threadB.id, status: "running" });
    expect(runB.threadId).toBe(threadB.id);

    const aRun = await getRunForUser(handle.db, { runId, userId: userA });
    expect(aRun?.threadId).toBe(threadA.id);
    expect(aRun?.status).toBe("running");
  });

  test("transitionRun must not update a run from another thread", async () => {
    const threadA = await createThread(handle.db, { userId: userA, botId: botA });
    const threadB = await createThread(handle.db, { userId: userB, botId: botB });
    const runId = crypto.randomUUID();

    await createRun(handle.db, { id: runId, threadId: threadA.id, status: "running" });

    const updated = await transitionRun(handle.db, {
      runId,
      threadId: threadB.id,
      from: ["running"],
      to: "completed",
      finishedAt: new Date(),
    });

    expect(updated).toEqual({ ok: false, current: null });

    const aRun = await getRunForUser(handle.db, { runId, userId: userA });
    expect(aRun?.status).toBe("running");
    expect(aRun?.finishedAt).toBeNull();
  });

  test("a: replaying the same id in the SAME thread inserts nothing and never overwrites content", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botA });
    const messageId = crypto.randomUUID();

    expect(
      await appendUserMessage(handle.db, {
        id: messageId,
        threadId: thread.id,
        userId: userA,
        content: { text: "original" },
      }),
    ).toBe(true);

    expect(
      await appendUserMessage(handle.db, {
        id: messageId,
        threadId: thread.id,
        userId: userA,
        content: { text: "rewritten" },
      }),
    ).toBe(false);

    expect(await countMessages(handle.db, { threadId: thread.id })).toBe(1);
    const rows = await handle.db.select().from(messages).where(eq(messages.id, messageId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.threadId).toBe(thread.id);
    expect(rows[0]?.content).toEqual({ text: "original" });
  });

  test("b: the same id in two threads of two users stays two independent rows", async () => {
    const threadA = await createThread(handle.db, { userId: userA, botId: botA });
    const threadB = await createThread(handle.db, { userId: userB, botId: botB });
    const messageId = crypto.randomUUID();

    expect(
      await appendUserMessage(handle.db, {
        id: messageId,
        threadId: threadA.id,
        userId: userA,
        content: { text: "A" },
      }),
    ).toBe(true);
    expect(
      await appendUserMessage(handle.db, {
        id: messageId,
        threadId: threadB.id,
        userId: userB,
        content: { text: "B" },
      }),
    ).toBe(true);

    const aRows = await loadMessages(handle.db, { threadId: threadA.id, userId: userA });
    const bRows = await loadMessages(handle.db, { threadId: threadB.id, userId: userB });
    expect(aRows).toHaveLength(1);
    expect(bRows).toHaveLength(1);
    expect(aRows[0]?.content).toEqual({ text: "A" });
    expect(bRows[0]?.content).toEqual({ text: "B" });

    const both = await handle.db.select().from(messages).where(eq(messages.id, messageId));
    expect(both).toHaveLength(2);
    expect(new Set(both.map((row) => row.threadId)).size).toBe(2);
  });

  test("c: parent_id and head_message_id cannot point at a message from another thread", async () => {
    const threadA = await createThread(handle.db, { userId: userA, botId: botA });
    const threadB = await createThread(handle.db, { userId: userB, botId: botB });
    const messageId = crypto.randomUUID();

    expect(
      await appendUserMessage(handle.db, {
        id: messageId,
        threadId: threadA.id,
        userId: userA,
        content: { text: "in thread A" },
      }),
    ).toBe(true);

    await expect(
      appendUserMessage(handle.db, {
        id: crypto.randomUUID(),
        threadId: threadB.id,
        userId: userB,
        parentId: messageId,
        content: { text: "cross-thread parent" },
      }),
    ).rejects.toThrow();

    await expect(
      handle.db
        .update(threads)
        .set({ headMessageId: "00000000-0000-0000-0000-000000000000-not-in-thread" })
        .where(eq(threads.id, threadA.id)),
    ).rejects.toThrow();
  });
});
