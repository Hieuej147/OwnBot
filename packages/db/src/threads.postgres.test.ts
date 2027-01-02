import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq, sql } from "drizzle-orm";
import { ChangeNotificationSchema } from "@ownbot/contracts";
import { CHANGE_CHANNEL, createDb, type DatabaseHandle } from "./client.ts";
import { createBot } from "./repos/bots.ts";
import { clearThreadContext } from "./repos/history.ts";
import { insertInterrupt } from "./repos/interrupts.ts";
import { appendMessages } from "./repos/messages.ts";
import { createRun, finishRun } from "./repos/runs.ts";
import { getChatReadPosition, updateThreadReadState } from "./repos/thread-read-state.ts";
import {
  archiveThread,
  createThread,
  getThreadForUser,
  listThreadsForBot,
  renameThread,
} from "./repos/threads.ts";
import { deleteUsersByIds } from "./repos/users.ts";
import { threads, users } from "./schema.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
const runTag = `${process.pid}-${Date.now()}`;

describe.skipIf(!enabled)("threads repo", () => {
  let handle: DatabaseHandle;
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  let botX: string;
  let botY: string;
  let botOfB: string;

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values([
      { id: userA, email: `threads-a-${runTag}@example.com` },
      { id: userB, email: `threads-b-${runTag}@example.com` },
    ]);
    botX = (await createBot(handle.db, { userId: userA, name: "X" })).id;
    botY = (await createBot(handle.db, { userId: userA, name: "Y" })).id;
    botOfB = (await createBot(handle.db, { userId: userB, name: "B" })).id;
  });

  afterAll(async () => {
    if (!handle) return;
    await deleteUsersByIds(handle.db, [userA, userB]);
    await handle.close();
  });

  test("listThreadsForBot returns only that bot's threads, most recently active first", async () => {
    const first = await createThread(handle.db, { userId: userA, botId: botX });
    const second = await createThread(handle.db, { userId: userA, botId: botX });
    const onY = await createThread(handle.db, { userId: userA, botId: botY });
    await createThread(handle.db, { userId: userB, botId: botOfB });
    // Later activity on the older thread puts it first; explicit times keep this deterministic.
    await handle.db
      .update(threads)
      .set({ updatedAt: new Date("2026-01-01T00:00:00Z") })
      .where(eq(threads.id, second.id));
    await handle.db
      .update(threads)
      .set({ updatedAt: new Date("2026-01-02T00:00:00Z") })
      .where(eq(threads.id, first.id));

    const listed = await listThreadsForBot(handle.db, { userId: userA, botId: botX });

    expect(listed.map((thread) => thread.id)).toEqual([first.id, second.id]);
    expect(listed.every((thread) => thread.botId === botX)).toBe(true);
    expect(
      (await listThreadsForBot(handle.db, { userId: userA, botId: botY })).map((t) => t.id),
    ).toEqual([onY.id]);
  });

  test("listThreadsForBot never returns another user's threads, even for a known bot id", async () => {
    const mine = await createThread(handle.db, { userId: userB, botId: botOfB });

    expect(
      (await listThreadsForBot(handle.db, { userId: userB, botId: botOfB })).map((t) => t.id),
    ).toContain(mine.id);
    expect(await listThreadsForBot(handle.db, { userId: userA, botId: botOfB })).toEqual([]);
    expect(await listThreadsForBot(handle.db, { userId: userB, botId: botX })).toEqual([]);
  });

  test("tracks visible replies, waiting questions, and terminal errors without counting internal steps", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botX });
    const scope = { userId: userA, threadId: thread.id };
    const position = async () => (await getChatReadPosition(handle.db, scope))!.readPosition;
    const finish = (runId: string, to: "completed" | "failed" | "cancelled") => {
      const type = to === "completed" ? "RUN_FINISHED" : "RUN_ERROR";
      return finishRun(handle.db, { ...scope, runId, to, from: ["running"], finishedAt: new Date(),
        events: [{ runId, type, payload: { type, runId, threadId: thread.id } }] });
    };
    const toolRun = await createRun(handle.db, { threadId: thread.id, status: "running" });
    await appendMessages(handle.db, { ...scope, parentId: null, createdAt: new Date(), messages: [
      { id: "prompt", role: "user", content: "Please start" },
      { id: "setup", role: "assistant", content: { text: "Hidden setup", setup: true } },
      { id: "tool-anchor", role: "assistant", runId: toolRun.id, content: { text: "", toolCalls: [] } },
      { id: "tool-step", role: "tool", runId: toolRun.id, content: "Internal result" },
    ] });
    expect((await finish(toolRun.id, "completed")).ok).toBe(true);
    expect(await position()).toEqual({ seq: 0, manualUnreadSeq: 0, unread: false });

    const routine = await createRun(handle.db, { threadId: thread.id, status: "running", initiator: "routine" });
    await appendMessages(handle.db, { ...scope, parentId: "tool-step", createdAt: new Date(), messages: [
      { id: "routine-reply", runId: routine.id, role: "assistant", content: { text: "Report ready" } },
    ] });
    expect((await finish(routine.id, "completed")).ok).toBe(true);
    const routinePosition = await position();
    expect(routinePosition.unread).toBe(true);
    await updateThreadReadState(handle.db, scope, { action: "read", seq: routinePosition.seq });
    expect(await renameThread(handle.db, { ...scope, title: "Sample title" })).toBeDefined();
    expect((await position()).unread).toBe(false);

    const stopped = await createRun(handle.db, { threadId: thread.id, status: "running" });
    await appendMessages(handle.db, { ...scope, parentId: "routine-reply", createdAt: new Date(), messages: [
      { id: "partial", runId: stopped.id, role: "assistant", content: { text: "A partial reply" } },
    ] });
    expect((await finish(stopped.id, "cancelled")).ok).toBe(true);
    expect((await position()).seq).toBeGreaterThan(routinePosition.seq);

    const failed = await createRun(handle.db, { threadId: thread.id, status: "running" });
    const question = await insertInterrupt(handle.db, { ...scope, botId: botX, runId: failed.id,
      kind: "question", reason: "input", anchorMessageId: "partial", toolCallId: "question-call", effectId: null,
      question: [{ id: "sample-choice", question: "Which option should we use?" }],
      expiresAt: new Date(Date.now() + 60_000) });
    const waiting = await getChatReadPosition(handle.db, scope);
    expect(waiting?.readPosition.unread).toBe(true);
    expect(waiting?.readTarget).toEqual({ kind: "interrupt", id: question.id });
    expect((await finish(failed.id, "failed")).ok).toBe(true);
    expect((await position()).seq).toBeGreaterThan(waiting!.readPosition.seq);
    expect(await clearThreadContext(handle.db, scope)).toMatchObject({ status: "cleared" });
    expect((await position()).unread).toBe(false);
  });

  test("publishes read changes to the owner once per actual mutation", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botX });
    const scope = { userId: userA, threadId: thread.id };
    const notifications: unknown[] = [];
    const sentinel = crypto.randomUUID();
    let flush!: () => void;
    const arrived = new Promise<void>((resolve) => { flush = resolve; });
    const listener = await handle.listen(CHANGE_CHANNEL, (payload) => {
      if (payload === sentinel) { flush(); return; }
      const { change, userIds } = ChangeNotificationSchema.parse(JSON.parse(payload));
      if ((change.topic === "thread" || change.topic === "thread-read") && change.id === thread.id) notifications.push({ userIds, change });
    });
    try {
      const marked = await updateThreadReadState(handle.db, scope, { action: "unread" });
      if (!marked || marked === "past_end") throw new Error("Could not mark the sample chat unread");
      expect(await updateThreadReadState(handle.db, scope, { action: "unread" })).toEqual(marked);
      const read = { action: "read", seq: marked.seq } as const;
      const cleared = await updateThreadReadState(handle.db, scope, read);
      await updateThreadReadState(handle.db, scope, read);
      expect(await updateThreadReadState(handle.db, { ...scope, userId: userB }, { action: "unread" })).toBeUndefined();
      await handle.db.execute(sql`select pg_notify(${CHANGE_CHANNEL}, ${sentinel})`);
      await arrived;
      // A read change carries the new position, so clients update unread state without reloading the chat.
      expect(notifications).toEqual([
        { userIds: [userA], change: { topic: "thread-read", id: thread.id, position: marked } },
        { userIds: [userA], change: { topic: "thread-read", id: thread.id, position: cleared } },
      ]);
    } finally {
      await listener.unlisten();
    }
  });

  test("archived threads leave the list but stay readable", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botY });

    const archived = await archiveThread(handle.db, { threadId: thread.id, userId: userA });

    expect(archived?.archivedAt).toBeInstanceOf(Date);
    const listed = await listThreadsForBot(handle.db, { userId: userA, botId: botY });
    expect(listed.map((t) => t.id)).not.toContain(thread.id);
    expect((await getThreadForUser(handle.db, { threadId: thread.id, userId: userA }))?.id).toBe(
      thread.id,
    );
  });

  test("archiving twice is a no-op that keeps the first archived_at", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botX });
    const first = await archiveThread(handle.db, { threadId: thread.id, userId: userA });

    expect(await archiveThread(handle.db, { threadId: thread.id, userId: userA })).toBeUndefined();

    const [row] = await handle.db.select().from(threads).where(eq(threads.id, thread.id));
    expect(row?.archivedAt?.toISOString()).toBe(first?.archivedAt?.toISOString());
  });

  test("rename and archive ignore another user's thread and change nothing", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botX, title: "mine" });

    expect(
      await renameThread(handle.db, { threadId: thread.id, userId: userB, title: "hijacked" }),
    ).toBeUndefined();
    expect(await archiveThread(handle.db, { threadId: thread.id, userId: userB })).toBeUndefined();

    const [row] = await handle.db.select().from(threads).where(eq(threads.id, thread.id));
    expect(row).toMatchObject({ title: "mine", archivedAt: null });
  });

  test("renaming an archived thread changes nothing", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botX, title: "before" });
    await archiveThread(handle.db, { threadId: thread.id, userId: userA });

    expect(
      await renameThread(handle.db, { threadId: thread.id, userId: userA, title: "after" }),
    ).toBeUndefined();

    const [row] = await handle.db.select().from(threads).where(eq(threads.id, thread.id));
    expect(row?.title).toBe("before");
  });
});
