import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, type DatabaseHandle } from "./client.ts";
import { createBot } from "./repos/bots.ts";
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
