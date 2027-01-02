import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { createDb, type DatabaseHandle, type Db } from "./client.ts";
import { messages, users } from "./schema.ts";
import { createThread, getThreadForUser } from "./repos/threads.ts";
import { loadThreadEvents, loadThreadEventsAfter } from "./repos/events.ts";
import { appendMessages, countMessages, loadMessages } from "./repos/messages.ts";
import { appendRunBatch } from "./repos/run-batch.ts";
import { createRun } from "./repos/runs.ts";
import { IsolationError, requireMembership } from "./scope.ts";
import { seedBot } from "./test-seed.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
const runId = `${process.pid}-${Date.now()}`;

/** Appends a user message the way the executor does; true when a row was inserted. */
async function appendUserMessage(
  db: Db,
  input: { id: string; threadId: string; userId: string; content: unknown },
): Promise<boolean> {
  const { inserted } = await appendMessages(db, {
    threadId: input.threadId,
    userId: input.userId,
    parentId: null,
    messages: [{ id: input.id, role: "user", content: input.content }],
    createdAt: new Date(),
  });
  return inserted.length > 0;
}

describe.skipIf(!enabled)("db isolation + message dedup", () => {
  let handle: DatabaseHandle;
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  let botA: string;

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values([
      { id: userA, email: `user-a-${runId}@example.com` },
      { id: userB, email: `user-b-${runId}@example.com` },
    ]);
    botA = (await seedBot(handle.db, { userId: userA })).id;
  });

  afterAll(async () => {
    if (!handle) return;
    await handle.db.delete(users).where(inArray(users.id, [userA, userB]));
    await handle.close();
  });

  test("user B cannot read user A's thread even when the thread id is known", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botA, title: "A" });
    await appendUserMessage(handle.db, {
      id: crypto.randomUUID(),
      threadId: thread.id,
      userId: userA,
      content: { text: "top secret" },
    });

    const asUserB = await loadMessages(handle.db, { threadId: thread.id, userId: userB });
    expect(asUserB).toEqual([]);

    const asUserA = await loadMessages(handle.db, { threadId: thread.id, userId: userA });
    expect(asUserA).toHaveLength(1);

    const threadAsUserB = await getThreadForUser(handle.db, {
      threadId: thread.id,
      userId: userB,
    });
    expect(threadAsUserB).toBeUndefined();

    await expect(
      requireMembership(handle.db, { userId: userB, threadId: thread.id, botId: botA }),
    ).rejects.toBeInstanceOf(IsolationError);
  });

  test("re-sending the same message id does not create a duplicate row", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botA });
    const id = crypto.randomUUID();

    const first = await appendUserMessage(handle.db, {
      id,
      threadId: thread.id,
      userId: userA,
      content: { text: "hello" },
    });
    const second = await appendUserMessage(handle.db, {
      id,
      threadId: thread.id,
      userId: userA,
      content: { text: "hello but edited" },
    });

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(await countMessages(handle.db, { threadId: thread.id })).toBe(1);

    const rows = await handle.db.select().from(messages).where(eq(messages.id, id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.content).toEqual({ text: "hello" });
  });

  test("updating a message's content changes it in place without duplicating", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botA });
    const run = await createRun(handle.db, { threadId: thread.id, status: "running" });
    const id = crypto.randomUUID();

    await appendMessages(handle.db, {
      threadId: thread.id,
      userId: userA,
      parentId: null,
      messages: [{ id, role: "assistant", content: { text: "" }, runId: run.id }],
      createdAt: new Date(),
    });
    // Streamed content is written by appendRunBatch, one checkpoint batch at a time.
    for (const text of ["partial", "partial answer complete"]) {
      expect(
        await appendRunBatch(handle.db, {
          threadId: thread.id,
          userId: userA,
          runId: run.id,
          pending: [{ type: "CUSTOM", payload: { type: "CUSTOM", messageId: id } }],
          project: () => [{ id, content: { text } }],
        }),
      ).toMatchObject({ ok: true });
    }

    expect(await countMessages(handle.db, { threadId: thread.id })).toBe(1);
    const rows = await handle.db.select().from(messages).where(eq(messages.id, id));
    expect(rows[0]?.content).toEqual({ text: "partial answer complete" });
  });

  test("logged events get increasing seq and replay resumes after a stored sequence", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botA });

    const { events: logged } = await appendMessages(handle.db, {
      threadId: thread.id,
      userId: userA,
      parentId: null,
      messages: [],
      createdAt: new Date(),
      events: () => [
        { type: "RUN_STARTED", payload: { type: "RUN_STARTED", threadId: thread.id } },
        { type: "RUN_FINISHED", payload: { type: "RUN_FINISHED", threadId: thread.id } },
      ],
    });
    const [first, second] = logged;

    expect(second!.seq).toBe(first!.seq + 1);

    const all = await loadThreadEvents(handle.db, { threadId: thread.id, userId: userA });
    expect(all.map((event) => event.type)).toEqual(["RUN_STARTED", "RUN_FINISHED"]);

    const after = await loadThreadEventsAfter(handle.db, {
      threadId: thread.id,
      userId: userA,
      afterSeq: first!.seq,
    });
    expect(after.map((event) => event.type)).toEqual(["RUN_FINISHED"]);
  });
});
