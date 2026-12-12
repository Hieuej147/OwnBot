import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { createDb, type DatabaseHandle } from "./client.ts";
import { events, messages, users, type Event } from "./schema.ts";
import { appendMessages } from "./repos/messages.ts";
import { type ProjectRunMessages, RunNotRunningError, appendRunBatch } from "./repos/run-batch.ts";
import { createRun, finishRun } from "./repos/runs.ts";
import { createThread } from "./repos/threads.ts";
import { IsolationError } from "./scope.ts";
import { seedBot } from "./test-seed.ts";

const enabled = process.env.VERIFY_DATABASE === "1";

const content = (messageId: string, delta: string) => ({
  type: "TEXT_MESSAGE_CONTENT",
  payload: { type: "TEXT_MESSAGE_CONTENT", messageId, delta },
});

/**
 * A stand-in for core's touchedMessageContents (db does not depend on core): the text of each
 * message a written row names, joined from the run's TEXT_MESSAGE_CONTENT rows. Records its calls.
 */
function textProjection(): { project: ProjectRunMessages; calls: Array<{ runEvents: Event[]; written: Event[] }> } {
  const calls: Array<{ runEvents: Event[]; written: Event[] }> = [];
  const messageId = (event: Event) => (event.payload as { messageId?: string }).messageId;
  return {
    calls,
    project: (runEvents, written) => {
      calls.push({ runEvents: [...runEvents], written: [...written] });
      const touched = new Set(written.map(messageId).filter((id) => id !== undefined));
      return [...touched].map((id) => ({
        id,
        content: {
          text: runEvents
            .filter((event) => event.type === "TEXT_MESSAGE_CONTENT" && messageId(event) === id)
            .map((event) => (event.payload as { delta: string }).delta)
            .join(""),
        },
      }));
    },
  };
}

describe.skipIf(!enabled)("a run's event batch", () => {
  let handle: DatabaseHandle;
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  let botA: string;
  let botB: string;

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values([
      { id: userA, email: `batch-a-${userA}@example.com` },
      { id: userB, email: `batch-b-${userB}@example.com` },
    ]);
    botA = (await seedBot(handle.db, { userId: userA })).id;
    botB = (await seedBot(handle.db, { userId: userB })).id;
  });

  afterAll(async () => {
    if (!handle) return;
    await handle.db.delete(users).where(eq(users.id, userA));
    await handle.db.delete(users).where(eq(users.id, userB));
    await handle.close();
  });

  /** A thread of `userId` with a running run that opened assistant message `messageId`. */
  async function runWithMessage(userId: string, botId: string, messageId: string) {
    const thread = await createThread(handle.db, { userId, botId });
    const run = await createRun(handle.db, { threadId: thread.id, status: "running" });
    await appendMessages(handle.db, {
      threadId: thread.id,
      userId,
      parentId: null,
      messages: [{ id: messageId, role: "assistant", content: { text: "" }, runId: run.id }],
      createdAt: new Date(),
      events: () => [
        { runId: run.id, type: "TEXT_MESSAGE_START", payload: { type: "TEXT_MESSAGE_START", messageId, role: "assistant" } },
      ],
    });
    return { thread, run, scope: { threadId: thread.id, userId, runId: run.id } };
  }

  const threadEvents = (threadId: string) =>
    handle.db.select().from(events).where(eq(events.threadId, threadId)).orderBy(asc(events.seq));

  const messageContent = async (threadId: string, id: string) => {
    const [row] = await handle.db
      .select({ content: messages.content })
      .from(messages)
      .where(and(eq(messages.threadId, threadId), eq(messages.id, id)));
    return row?.content;
  };

  test("appends the rows with consecutive seqs and sets the touched message's content", async () => {
    const { thread, scope } = await runWithMessage(userA, botA, "a1");
    const { project, calls } = textProjection();

    const first = await appendRunBatch(handle.db, { ...scope, pending: [content("a1", "Xin chào "), content("a1", "😀 ")], project });
    const second = await appendRunBatch(handle.db, { ...scope, pending: [content("a1", "日本語")], project });

    expect(first.ok && second.ok).toBe(true);
    const stored = await threadEvents(thread.id);
    expect(stored.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
    expect(stored.map((row) => row.runId)).toEqual(stored.map(() => scope.runId));
    expect(stored.slice(1).map((row) => (row.payload as { delta: string }).delta)).toEqual(["Xin chào ", "😀 ", "日本語"]);
    expect(await messageContent(thread.id, "a1")).toEqual({ text: "Xin chào 😀 日本語" });
    // The projection reads every row of the run, the batch just written included.
    expect(calls.at(-1)!.runEvents.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
    expect(calls.at(-1)!.written.map((row) => row.seq)).toEqual([4]);
    expect(second.ok && second.events.map((row) => row.seq)).toEqual([4]);
  });

  test("concurrent batches of one thread get distinct consecutive seqs", async () => {
    const { thread, scope } = await runWithMessage(userA, botA, "a1");
    const { project } = textProjection();
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        appendRunBatch(handle.db, { ...scope, pending: [content("a1", `${index}`), content("a1", ".")], project }),
      ),
    );
    expect((await threadEvents(thread.id)).map((row) => row.seq)).toEqual(Array.from({ length: 17 }, (_, index) => index + 1));
  });

  test("another user's thread: IsolationError, nothing written", async () => {
    const { thread, run } = await runWithMessage(userA, botA, "a1");
    const { project, calls } = textProjection();
    await expect(
      appendRunBatch(handle.db, { threadId: thread.id, userId: userB, runId: run.id, pending: [content("a1", "B")], project }),
    ).rejects.toBeInstanceOf(IsolationError);
    expect(await threadEvents(thread.id)).toHaveLength(1);
    expect(await messageContent(thread.id, "a1")).toEqual({ text: "" });
    expect(calls).toHaveLength(0);
  });

  test("a run of another thread, or one not running: nothing written, the status found is returned", async () => {
    const { thread, run, scope } = await runWithMessage(userA, botA, "a1");
    const other = await runWithMessage(userA, botA, "a2");
    const { project } = textProjection();

    expect(
      await appendRunBatch(handle.db, { ...scope, runId: other.run.id, pending: [content("a1", "x")], project }),
    ).toEqual({ ok: false, current: null });

    await finishRun(handle.db, { ...scope, from: ["running"], to: "cancelled", finishedAt: new Date(), events: [] });
    expect(await appendRunBatch(handle.db, { ...scope, pending: [content("a1", "late")], project })).toEqual({
      ok: false,
      current: "cancelled",
    });
    expect(await threadEvents(thread.id)).toHaveLength(1);
    expect(await messageContent(thread.id, "a1")).toEqual({ text: "" });
    expect(run.status).toBe("running");
  });

  test("only messages of this thread written by this run are updated", async () => {
    const mine = await runWithMessage(userA, botA, "shared-id");
    const theirs = await runWithMessage(userB, botB, "shared-id");
    const earlier = await runWithMessage(userA, botA, "a-old");
    // A message of the same thread from an earlier run (ended: one running run per thread).
    const sameThreadOtherRun = await createRun(handle.db, { threadId: mine.thread.id, status: "completed" });
    await appendMessages(handle.db, {
      threadId: mine.thread.id,
      userId: userA,
      parentId: null,
      messages: [{ id: "other-run", role: "assistant", content: { text: "keep" }, runId: sameThreadOtherRun.id }],
      createdAt: new Date(),
    });
    const project: ProjectRunMessages = () => [
      { id: "shared-id", content: { text: "mine" } },
      { id: "other-run", content: { text: "overwritten" } },
      { id: "a-old", content: { text: "overwritten" } },
    ];

    await appendRunBatch(handle.db, { ...mine.scope, pending: [content("shared-id", "mine")], project });

    expect(await messageContent(mine.thread.id, "shared-id")).toEqual({ text: "mine" });
    expect(await messageContent(theirs.thread.id, "shared-id")).toEqual({ text: "" });
    expect(await messageContent(mine.thread.id, "other-run")).toEqual({ text: "keep" });
    expect(await messageContent(earlier.thread.id, "a-old")).toEqual({ text: "" });
  });

  test("an error rolls the whole batch back: no rows, content unchanged", async () => {
    const { thread, scope } = await runWithMessage(userA, botA, "a1");
    const { project } = textProjection();
    // Postgres rejects U+0000 in jsonb; the first row alone would be valid.
    await expect(
      appendRunBatch(handle.db, { ...scope, pending: [content("a1", "ok"), content("a1", "bad\u0000")], project }),
    ).rejects.toThrow();
    await expect(
      appendRunBatch(handle.db, {
        ...scope,
        pending: [content("a1", "ok")],
        project: () => {
          throw new Error("projection failed");
        },
      }),
    ).rejects.toThrow("projection failed");
    expect(await threadEvents(thread.id)).toHaveLength(1);
    expect(await messageContent(thread.id, "a1")).toEqual({ text: "" });
  });

  test("appendMessages with a batch: the pending rows come first, the run's messages are updated", async () => {
    const { thread, scope } = await runWithMessage(userA, botA, "a1");
    const { project } = textProjection();

    const result = await appendMessages(handle.db, {
      threadId: thread.id,
      userId: userA,
      parentId: "a1",
      messages: [{ id: "a2", role: "assistant", content: { text: "" }, runId: scope.runId }],
      createdAt: new Date(),
      events: () => [
        { runId: scope.runId, type: "TEXT_MESSAGE_START", payload: { type: "TEXT_MESSAGE_START", messageId: "a2", role: "assistant" } },
        { runId: scope.runId, ...content("a2", "first") },
      ],
      batch: { runId: scope.runId, pending: [content("a1", "done")], project },
    });

    expect(result.events.map((row) => [row.seq, row.type])).toEqual([
      [2, "TEXT_MESSAGE_CONTENT"],
      [3, "TEXT_MESSAGE_START"],
      [4, "TEXT_MESSAGE_CONTENT"],
    ]);
    expect(await messageContent(thread.id, "a1")).toEqual({ text: "done" });
    expect(await messageContent(thread.id, "a2")).toEqual({ text: "first" });
  });

  test("appendMessages with a batch of a run not running: RunNotRunningError, nothing written", async () => {
    const { thread, scope } = await runWithMessage(userA, botA, "a1");
    await finishRun(handle.db, { ...scope, from: ["running"], to: "completed", finishedAt: new Date(), events: [] });
    const { project } = textProjection();

    const write = appendMessages(handle.db, {
      threadId: thread.id,
      userId: userA,
      parentId: "a1",
      messages: [{ id: "a2", role: "assistant", content: { text: "" }, runId: scope.runId }],
      createdAt: new Date(),
      batch: { runId: scope.runId, pending: [content("a1", "late")], project },
    });

    await expect(write).rejects.toBeInstanceOf(RunNotRunningError);
    await expect(write).rejects.toMatchObject({ current: "completed" });
    expect(await threadEvents(thread.id)).toHaveLength(1);
    expect(await messageContent(thread.id, "a2")).toBeUndefined();
  });

  test("finishRun with a batch: pending rows before the terminal; a lost compare-and-set drops both", async () => {
    const { thread, scope } = await runWithMessage(userA, botA, "a1");
    const { project } = textProjection();
    const terminal = { runId: scope.runId, type: "RUN_FINISHED", payload: { type: "RUN_FINISHED" } };

    const won = await finishRun(handle.db, {
      ...scope,
      from: ["running"],
      to: "completed",
      finishedAt: new Date(),
      events: [terminal],
      batch: { pending: [content("a1", "Hello")], project },
    });
    const lost = await finishRun(handle.db, {
      ...scope,
      from: ["running"],
      to: "cancelled",
      finishedAt: new Date(),
      events: [terminal],
      batch: { pending: [content("a1", " again")], project },
    });

    expect(won.ok && won.events.map((row) => [row.seq, row.type])).toEqual([
      [2, "TEXT_MESSAGE_CONTENT"],
      [3, "RUN_FINISHED"],
    ]);
    expect(lost).toEqual({ ok: false, current: "completed" });
    expect(await threadEvents(thread.id)).toHaveLength(3);
    expect(await messageContent(thread.id, "a1")).toEqual({ text: "Hello" });
  });
});
