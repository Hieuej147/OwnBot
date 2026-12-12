import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { createDb, type DatabaseHandle } from "./client.ts";
import { events, messages, threads, users } from "./schema.ts";
import { appendMessages } from "./repos/messages.ts";
import { appendRunBatch } from "./repos/run-batch.ts";
import { createRun } from "./repos/runs.ts";
import { createThread } from "./repos/threads.ts";
import { IsolationError } from "./scope.ts";
import { seedBot } from "./test-seed.ts";

const enabled = process.env.VERIFY_DATABASE === "1";

/** Postgres SQLSTATE of an error thrown by drizzle (the driver error is the cause). */
function sqlState(error: unknown): string | undefined {
  const cause = (error as { cause?: { code?: string } })?.cause;
  return cause?.code ?? (error as { code?: string })?.code;
}

describe.skipIf(!enabled)("message tree writes", () => {
  let handle: DatabaseHandle;
  const userId = crypto.randomUUID();
  const otherUserId = crypto.randomUUID();
  let botId: string;

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values([
      { id: userId, email: `tree-${userId}@example.com` },
      { id: otherUserId, email: `tree-${otherUserId}@example.com` },
    ]);
    botId = (await seedBot(handle.db, { userId })).id;
  });

  afterAll(async () => {
    if (!handle) return;
    await handle.db.delete(users).where(eq(users.id, userId));
    await handle.db.delete(users).where(eq(users.id, otherUserId));
    await handle.close();
  });

  async function head(threadId: string) {
    const [row] = await handle.db
      .select({ head: threads.headMessageId })
      .from(threads)
      .where(eq(threads.id, threadId));
    return row?.head;
  }

  async function tree(threadId: string) {
    return handle.db
      .select({ id: messages.id, parentId: messages.parentId, role: messages.role })
      .from(messages)
      .where(eq(messages.threadId, threadId))
      .orderBy(asc(messages.createdAt), asc(messages.id));
  }

  async function threadEvents(threadId: string) {
    return handle.db
      .select()
      .from(events)
      .where(eq(events.threadId, threadId))
      .orderBy(asc(events.seq));
  }

  test("appendMessages sets the parent, moves the head and logs the event with the message's created_at", async () => {
    const thread = await createThread(handle.db, { userId, botId });
    const createdAt = new Date("2026-10-15T10:00:00.000Z");

    await appendMessages(handle.db, {
      threadId: thread.id,
      userId,
      parentId: null,
      messages: [{ id: "u1", role: "user", content: { text: "hi" } }],
      createdAt,
    });
    const result = await appendMessages(handle.db, {
      threadId: thread.id,
      userId,
      parentId: "u1",
      messages: [{ id: "a1", role: "assistant", content: { text: "" }, runId: crypto.randomUUID() }],
      createdAt: new Date("2026-10-15T10:00:01.000Z"),
      events: () => [{ runId: null, type: "thread.message.created", payload: { messageId: "a1" } }],
    });

    expect(result).toMatchObject({
      inserted: [{ id: "a1", parentId: "u1" }],
      createdAt: new Date("2026-10-15T10:00:01.000Z"),
    });
    expect(await tree(thread.id)).toEqual([
      { id: "u1", parentId: null, role: "user" },
      { id: "a1", parentId: "u1", role: "assistant" },
    ]);
    expect(await head(thread.id)).toBe("a1");
    const logged = await threadEvents(thread.id);
    expect(logged.map((event) => [event.type, event.seq])).toEqual([["thread.message.created", 1]]);
    const [a1] = await handle.db
      .select({ createdAt: messages.createdAt })
      .from(messages)
      .where(and(eq(messages.threadId, thread.id), eq(messages.id, "a1")));
    expect(logged[0]?.createdAt).toEqual(a1?.createdAt);
  });

  test("a replayed id inserts nothing and leaves parent and head unchanged", async () => {
    const thread = await createThread(handle.db, { userId, botId });
    for (const [id, parentId] of [["u1", null], ["a1", "u1"]] as const) {
      await appendMessages(handle.db, {
        threadId: thread.id,
        userId,
        parentId,
        messages: [{ id, role: id === "u1" ? "user" : "assistant", content: { text: id } }],
        createdAt: new Date(),
      });
    }

    const replay = await appendMessages(handle.db, {
      threadId: thread.id,
      userId,
      parentId: "a1",
      messages: [{ id: "u1", role: "user", content: { text: "rewritten" } }],
      createdAt: new Date(),
    });

    expect(replay.inserted).toEqual([]);
    expect(await tree(thread.id)).toEqual([
      { id: "u1", parentId: null, role: "user" },
      { id: "a1", parentId: "u1", role: "assistant" },
    ]);
    expect(await head(thread.id)).toBe("a1");
  });

  test("appendMessages chains several messages, skips replayed ids and builds the events from what it inserted", async () => {
    const thread = await createThread(handle.db, { userId, botId });
    await appendMessages(handle.db, {
      threadId: thread.id,
      userId,
      parentId: null,
      messages: [{ id: "u1", role: "user", content: { text: "one" } }],
      createdAt: new Date(),
    });

    const seen: unknown[] = [];
    const result = await appendMessages(handle.db, {
      threadId: thread.id,
      userId,
      parentId: "u1",
      messages: [
        { id: "u2", role: "user", content: { text: "two" } },
        { id: "u1", role: "user", content: { text: "replayed" } },
        { id: "u3", role: "user", content: { text: "three" } },
      ],
      createdAt: new Date(),
      events: (inserted) => {
        seen.push(inserted);
        return inserted.map((message) => ({ runId: null, type: "linked", payload: message }));
      },
    });

    const linked = [
      { id: "u2", parentId: "u1" },
      { id: "u3", parentId: "u2" },
    ];
    expect(seen).toEqual([linked]);
    expect(result.inserted).toEqual(linked);
    expect(result.events.map((event) => [event.type, event.payload, event.seq])).toEqual([
      ["linked", linked[0], 1],
      ["linked", linked[1], 2],
    ]);
    expect(await tree(thread.id)).toEqual([
      { id: "u1", parentId: null, role: "user" },
      { id: "u2", parentId: "u1", role: "user" },
      { id: "u3", parentId: "u2", role: "user" },
    ]);
    expect(await head(thread.id)).toBe("u3");
  });

  test("a message written in the same millisecond as the latest one still sorts after it", async () => {
    const thread = await createThread(handle.db, { userId, botId });
    const sameMillisecond = new Date("2026-10-15T10:00:00.000Z");
    const ids = ["z-first", "m-second", "a-third"];
    let parentId: string | null = null;
    for (const id of ids) {
      await appendMessages(handle.db, {
        threadId: thread.id,
        userId,
        parentId,
        messages: [{ id, role: "user", content: { text: id } }],
        createdAt: sameMillisecond,
      });
      parentId = id;
    }
    expect((await tree(thread.id)).map((row) => row.id)).toEqual(ids);
  });

  test("appendRunBatch changes only the content: parent, role and run stay", async () => {
    const thread = await createThread(handle.db, { userId, botId });
    const runId = (await createRun(handle.db, { threadId: thread.id, status: "running" })).id;
    await appendMessages(handle.db, {
      threadId: thread.id,
      userId,
      parentId: null,
      messages: [{ id: "u1", role: "user", content: { text: "hi" } }],
      createdAt: new Date(),
    });
    await appendMessages(handle.db, {
      threadId: thread.id,
      userId,
      parentId: "u1",
      messages: [{ id: "a1", role: "assistant", content: { text: "" }, runId }],
      createdAt: new Date(),
    });

    expect(
      await appendRunBatch(handle.db, {
        threadId: thread.id,
        userId,
        runId,
        pending: [{ type: "TEXT_MESSAGE_CONTENT", payload: { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "Hello" } }],
        project: () => [{ id: "a1", content: { text: "Hello" } }],
      }),
    ).toMatchObject({ ok: true });

    const [a1] = await handle.db
      .select()
      .from(messages)
      .where(and(eq(messages.threadId, thread.id), eq(messages.id, "a1")));
    expect(a1).toMatchObject({
      parentId: "u1",
      role: "assistant",
      runId,
      content: { text: "Hello" },
    });
    expect(await head(thread.id)).toBe("a1");
    expect((await threadEvents(thread.id)).map((event) => event.type)).toEqual(["TEXT_MESSAGE_CONTENT"]);
  });

  test("the composite FK rejects a parent from another thread; nothing of the write is kept", async () => {
    const threadA = await createThread(handle.db, { userId, botId });
    const threadB = await createThread(handle.db, { userId, botId });
    await appendMessages(handle.db, {
      threadId: threadA.id,
      userId,
      parentId: null,
      messages: [{ id: "a-root", role: "user", content: { text: "A" } }],
      createdAt: new Date(),
    });

    const error = await appendMessages(handle.db, {
      threadId: threadB.id,
      userId,
      parentId: "a-root",
      messages: [{ id: "b1", role: "user", content: { text: "B" } }],
      createdAt: new Date(),
      events: () => [{ runId: null, type: "thread.message.created", payload: {} }],
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(sqlState(error)).toBe("23503");
    expect(await tree(threadB.id)).toEqual([]);
    expect(await head(threadB.id)).toBeNull();
    expect(await threadEvents(threadB.id)).toEqual([]);
  });

  test("writes to another user's thread are refused before anything is written", async () => {
    const thread = await createThread(handle.db, { userId, botId });

    await expect(
      appendMessages(handle.db, {
        threadId: thread.id,
        userId: otherUserId,
        parentId: null,
        messages: [{ id: "x", role: "user", content: { text: "intruder" } }],
        createdAt: new Date(),
      }),
    ).rejects.toBeInstanceOf(IsolationError);
    await expect(
      appendMessages(handle.db, {
        threadId: thread.id,
        userId: otherUserId,
        parentId: null,
        messages: [],
        createdAt: new Date(),
        events: () => [{ runId: null, type: "RUN_STARTED", payload: {} }],
      }),
    ).rejects.toBeInstanceOf(IsolationError);

    expect(await tree(thread.id)).toEqual([]);
    expect(await threadEvents(thread.id)).toEqual([]);
  });

  test("concurrent writes in one thread do not collide on seq (no 23505) and keep seq contiguous", async () => {
    const thread = await createThread(handle.db, { userId, botId });
    const writes = Array.from({ length: 20 }, (_, index) =>
      index % 2 === 0
        ? appendMessages(handle.db, {
            threadId: thread.id,
            userId,
            parentId: null,
            messages: [{ id: `m${index}`, role: "user", content: { text: `${index}` } }],
            createdAt: new Date(),
            events: () => [{ runId: null, type: "thread.message.created", payload: { index } }],
          })
        : appendMessages(handle.db, {
            threadId: thread.id,
            userId,
            parentId: null,
            messages: [],
            createdAt: new Date(),
            events: () => [{ runId: null, type: "RUN_STARTED", payload: { index } }],
          }),
    );

    const results = await Promise.allSettled(writes);
    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    const logged = await threadEvents(thread.id);
    expect(logged.map((event) => event.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(await tree(thread.id)).toHaveLength(10);
  });
});
