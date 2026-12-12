import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createDb, type DatabaseHandle } from "./client.ts";
import { createBot } from "./repos/bots.ts";
import {
  archiveThread,
  createThread,
  getThreadForUser,
  renameThread,
  setFirstMessageTitle,
  setGeneratedTitle,
} from "./repos/threads.ts";
import { deleteUsersByIds } from "./repos/users.ts";
import { threads, users } from "./schema.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
const runTag = `${process.pid}-${Date.now()}`;

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const cause = (error as { cause?: { message?: string } }).cause;
    return cause?.message ?? (error as Error).message;
  }
  throw new Error("expected the statement to fail");
}

describe.skipIf(!enabled)("thread title source", () => {
  let handle: DatabaseHandle;
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  let botA: string;
  let botB: string;

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values([
      { id: userA, email: `title-a-${runTag}@example.com` },
      { id: userB, email: `title-b-${runTag}@example.com` },
    ]);
    botA = (await createBot(handle.db, { userId: userA, name: "A" })).id;
    botB = (await createBot(handle.db, { userId: userB, name: "B" })).id;
  });

  afterAll(async () => {
    if (!handle) return;
    await deleteUsersByIds(handle.db, [userA, userB]);
    await handle.close();
  });

  async function read(threadId: string, userId = userA) {
    const thread = await getThreadForUser(handle.db, { threadId, userId });
    return { title: thread?.title, source: thread?.titleSource, updatedAt: thread?.updatedAt.getTime() };
  }

  test("a thread created without a title has no source; with one, the user's", async () => {
    const untitled = await createThread(handle.db, { userId: userA, botId: botA });
    const named = await createThread(handle.db, { userId: userA, botId: botA, title: "Kế hoạch" });
    expect([untitled.title, untitled.titleSource]).toEqual([null, null]);
    expect([named.title, named.titleSource]).toEqual(["Kế hoạch", "user"]);
  });

  test("the first-message title is set once, only on an untitled thread, without touching updated_at", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botA });
    const before = await read(thread.id);
    expect(await setFirstMessageTitle(handle.db, { threadId: thread.id, userId: userA, title: "Xin chào" })).toBe(true);
    expect(await read(thread.id)).toEqual({ title: "Xin chào", source: "first_message", updatedAt: before.updatedAt });
    expect(await setFirstMessageTitle(handle.db, { threadId: thread.id, userId: userA, title: "Again" })).toBe(false);
    expect((await read(thread.id)).title).toBe("Xin chào");
  });

  test("a generated title replaces only the first-message title", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botA });
    // No title yet: nothing to replace.
    expect(await setGeneratedTitle(handle.db, { threadId: thread.id, userId: userA, title: "AI" })).toBe(false);
    await setFirstMessageTitle(handle.db, { threadId: thread.id, userId: userA, title: "hello there" });
    const before = await read(thread.id);
    expect(await setGeneratedTitle(handle.db, { threadId: thread.id, userId: userA, title: "Greeting" })).toBe(true);
    expect(await read(thread.id)).toEqual({ title: "Greeting", source: "ai", updatedAt: before.updatedAt });
    // Generated once: a second generation does not replace it.
    expect(await setGeneratedTitle(handle.db, { threadId: thread.id, userId: userA, title: "Other" })).toBe(false);
    expect((await read(thread.id)).title).toBe("Greeting");
  });

  test("a rename makes the title the user's, and a generated title never replaces it", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botA });
    await setFirstMessageTitle(handle.db, { threadId: thread.id, userId: userA, title: "hello there" });
    await renameThread(handle.db, { threadId: thread.id, userId: userA, title: "Mine" });
    expect((await read(thread.id)).source).toBe("user");
    expect(await setGeneratedTitle(handle.db, { threadId: thread.id, userId: userA, title: "AI" })).toBe(false);
    expect((await read(thread.id)).title).toBe("Mine");

    // Renamed after a generated title: the user's too.
    const generated = await createThread(handle.db, { userId: userA, botId: botA });
    await setFirstMessageTitle(handle.db, { threadId: generated.id, userId: userA, title: "hi" });
    await setGeneratedTitle(handle.db, { threadId: generated.id, userId: userA, title: "Greeting" });
    await renameThread(handle.db, { threadId: generated.id, userId: userA, title: "Mine again" });
    expect(await read(generated.id)).toMatchObject({ title: "Mine again", source: "user" });
  });

  test("another user's thread and an archived thread are never titled", async () => {
    const theirs = await createThread(handle.db, { userId: userB, botId: botB });
    expect(await setFirstMessageTitle(handle.db, { threadId: theirs.id, userId: userA, title: "x" })).toBe(false);
    await setFirstMessageTitle(handle.db, { threadId: theirs.id, userId: userB, title: "theirs" });
    expect(await setGeneratedTitle(handle.db, { threadId: theirs.id, userId: userA, title: "x" })).toBe(false);
    expect(await read(theirs.id, userB)).toMatchObject({ title: "theirs", source: "first_message" });

    const archived = await createThread(handle.db, { userId: userA, botId: botA });
    await setFirstMessageTitle(handle.db, { threadId: archived.id, userId: userA, title: "old" });
    await archiveThread(handle.db, { threadId: archived.id, userId: userA });
    expect(await setGeneratedTitle(handle.db, { threadId: archived.id, userId: userA, title: "x" })).toBe(false);
    const untitled = await createThread(handle.db, { userId: userA, botId: botA });
    await archiveThread(handle.db, { threadId: untitled.id, userId: userA });
    expect(await setFirstMessageTitle(handle.db, { threadId: untitled.id, userId: userA, title: "x" })).toBe(false);
  });

  test("CHECK: a title has a known source and a source has a title", async () => {
    const thread = await createThread(handle.db, { userId: userA, botId: botA });
    expect(
      await rejection(handle.db.update(threads).set({ title: "no source" }).where(eq(threads.id, thread.id))),
    ).toContain("threads_title_has_source_check");
    expect(
      await rejection(handle.db.update(threads).set({ titleSource: "user" }).where(eq(threads.id, thread.id))),
    ).toContain("threads_title_has_source_check");
    expect(
      await rejection(
        handle.db.execute(sql`update threads set title = 'x', title_source = 'robot' where id = ${thread.id}`),
      ),
    ).toContain("threads_title_source_check");
  });
});
