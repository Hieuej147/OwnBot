import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { and, eq } from "drizzle-orm";
import { countMessages, deleteUsersByIds, threads } from "@ownbot/db";
import { THREAD_TITLE_MAX_LENGTH } from "@ownbot/contracts";
import {
  type AgentHarness,
  createAgentHarness,
  seededBotId,
  getMessages,
  postRun,
  readSseEvents,
  runBody,
  seedActor,
  asUser,
} from "@ownbot/testkit";

const enabled = process.env.VERIFY_DATABASE === "1";

interface ThreadJson {
  id: string;
  botId: string;
  title: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

function userMessage(text: string): { id: string; role: "user"; content: string } {
  return { id: crypto.randomUUID(), role: "user", content: text };
}

describe.skipIf(!enabled)("thread API scoped by user and bot", () => {
  let harness: AgentHarness;
  const actors: string[] = [];

  beforeAll(() => {
    harness = createAgentHarness();
  });

  afterAll(async () => {
    if (!harness) return;
    await deleteUsersByIds(harness.db, actors);
    await harness.handle.close();
  });

  async function makeActor(): Promise<string> {
    const id = await seedActor(harness.db);
    actors.push(id);
    return id;
  }

  function api(userId: string, method: string, path: string, body?: unknown): Promise<Response> {
    return Promise.resolve(
      harness.app.request(path, {
        method,
        headers: { "content-type": "application/json", ...asUser(userId) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  }

  async function createBot(userId: string, name: string): Promise<string> {
    const response = await api(userId, "POST", "/api/bots", { name });
    expect(response.status).toBe(201);
    return ((await response.json()) as { bot: { id: string } }).bot.id;
  }

  async function createThread(
    userId: string,
    botId: string,
    body: Record<string, unknown> = {},
  ): Promise<ThreadJson> {
    const response = await api(userId, "POST", `/api/bots/${botId}/threads`, body);
    expect(response.status).toBe(201);
    return ((await response.json()) as { thread: ThreadJson }).thread;
  }

  async function listThreads(userId: string, botId: string): Promise<ThreadJson[]> {
    const response = await api(userId, "GET", `/api/bots/${botId}/threads`);
    expect(response.status).toBe(200);
    return ((await response.json()) as { threads: ThreadJson[] }).threads;
  }

  async function threadRow(threadId: string) {
    const [row] = await harness.db.select().from(threads).where(eq(threads.id, threadId));
    return row;
  }

  async function sendMessage(
    userId: string,
    botId: string,
    threadId: string,
    text: string,
  ): Promise<Response> {
    return postRun(harness.app, {
      userId,
      botId,
      body: runBody({ threadId, messages: [userMessage(text)] }),
    });
  }

  test("create, list and rename preserve the exact thread response", async () => {
    const userId = await makeActor();
    const botId = await createBot(userId, "Wire");
    const created = await api(userId, "POST", `/api/bots/${botId}/threads`, { title: "  Title  " });
    expect(created.status).toBe(201);
    const text = await created.text();
    const { thread } = JSON.parse(text) as { thread: ThreadJson };
    const expected = { id: thread.id, botId, title: "Title", createdAt: thread.createdAt, updatedAt: thread.updatedAt, archivedAt: null, unread: false };
    expect(text).toBe(JSON.stringify({ thread: expected }));
    const listed = await api(userId, "GET", `/api/bots/${botId}/threads`);
    expect(listed.status).toBe(200);
    expect(await listed.text()).toBe(JSON.stringify({ threads: [expected] }));
    const renamed = await api(userId, "PATCH", `/api/threads/${thread.id}`, { title: "  Changed  " });
    expect(renamed.status).toBe(200);
    const renamedText = await renamed.text();
    const changed = JSON.parse(renamedText) as { thread: ThreadJson };
    expect(renamedText).toBe(JSON.stringify({ thread: { ...expected, title: "Changed", updatedAt: changed.thread.updatedAt } }));
    const history = await getMessages(harness.app, { userId, threadId: thread.id });
    expect(history.status).toBe(200);
    expect(await history.json()).toEqual({
      messages: [], headId: null, activeRun: null, queue: [], readPosition: { seq: 0, manualUnreadSeq: 0, unread: false },
    });
  });

  test("a thread of bot X never appears under bot Y", async () => {
    const userId = await makeActor();
    const botX = await createBot(userId, "X");
    const botY = await createBot(userId, "Y");

    const onX = await createThread(userId, botX);
    const onY = await createThread(userId, botY);
    // A thread that a run creates on its own must land under its bot as well.
    const viaRun = crypto.randomUUID();
    expect((await sendMessage(userId, botY, viaRun, "hello")).status).toBe(200);

    expect((await listThreads(userId, botX)).map((thread) => thread.id)).toEqual([onX.id]);
    expect((await listThreads(userId, botY)).map((thread) => thread.id).sort()).toEqual(
      [onY.id, viaRun].sort(),
    );
    const defaultBot = await seededBotId(harness.app, userId);
    expect(await listThreads(userId, defaultBot)).toEqual([]);
  });

  test("New chat attaches the thread to the bot in the URL and returns no server-only fields", async () => {
    const userId = await makeActor();
    const botX = await createBot(userId, "X");
    const botY = await createBot(userId, "Y");

    const created = await createThread(userId, botY, { title: "  Plans  " });

    expect(created).toMatchObject({ botId: botY, title: "Plans", archivedAt: null });
    expect(created).not.toHaveProperty("userId");
    expect(await threadRow(created.id)).toMatchObject({ userId, botId: botY });
    expect(await listThreads(userId, botX)).toEqual([]);
  });

  test("a new thread has no title and no messages; a run in it goes to the same bot", async () => {
    const userId = await makeActor();
    const botX = await createBot(userId, "X");
    const created = await createThread(userId, botX);
    expect(created.title).toBeNull();

    const empty = await getMessages(harness.app, { userId, threadId: created.id });
    expect(((await empty.json()) as { messages: unknown[] }).messages).toEqual([]);

    const run = await sendMessage(userId, botX, created.id, "first");
    expect((await readSseEvents(run)).map((event) => event.type)).toContain("RUN_FINISHED");
    expect(await countMessages(harness.db, { threadId: created.id })).toBe(2);
    expect((await listThreads(userId, botX)).map((thread) => thread.id)).toEqual([created.id]);
  });

  test("the list is newest-activity first", async () => {
    const userId = await makeActor();
    const botX = await createBot(userId, "X");
    const older = await createThread(userId, botX);
    const newer = await createThread(userId, botX);
    expect((await listThreads(userId, botX)).map((thread) => thread.id)).toEqual([
      newer.id,
      older.id,
    ]);

    // A run on the older thread makes it the most recently active.
    await (await sendMessage(userId, botX, older.id, "bump")).text();

    expect((await listThreads(userId, botX)).map((thread) => thread.id)).toEqual([
      older.id,
      newer.id,
    ]);
  });

  test("a run on a thread of another bot of the same user is refused", async () => {
    const userId = await makeActor();
    const botX = await createBot(userId, "X");
    const botY = await createBot(userId, "Y");
    const onX = await createThread(userId, botX);

    const response = await sendMessage(userId, botY, onX.id, "wrong bot");

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "thread_bot_mismatch" });
    expect(await countMessages(harness.db, { threadId: onX.id })).toBe(0);
  });

  test("two actors cannot see or touch each other's threads", async () => {
    const alice = await makeActor();
    const bob = await makeActor();
    const aliceBot = await createBot(alice, "Alice bot");
    const bobBot = await createBot(bob, "Bob bot");
    const aliceThread = await createThread(alice, aliceBot, { title: "private" });
    await (await sendMessage(alice, aliceBot, aliceThread.id, "secret")).text();
    const bobThread = await createThread(bob, bobBot);

    // Bob cannot list or create under Alice's bot.
    expect((await api(bob, "GET", `/api/bots/${aliceBot}/threads`)).status).toBe(404);
    expect((await api(bob, "POST", `/api/bots/${aliceBot}/threads`, {})).status).toBe(404);
    // Nor rename, delete, read or run in Alice's thread.
    expect(
      (await api(bob, "PATCH", `/api/threads/${aliceThread.id}`, { title: "hijacked" })).status,
    ).toBe(404);
    expect((await api(bob, "DELETE", `/api/threads/${aliceThread.id}`)).status).toBe(404);
    expect((await getMessages(harness.app, { userId: bob, threadId: aliceThread.id })).status).toBe(
      404,
    );
    expect((await sendMessage(bob, bobBot, aliceThread.id, "intrude")).status).toBe(404);

    // Alice's thread is untouched and Bob created nothing under her bot.
    expect(await threadRow(aliceThread.id)).toMatchObject({
      userId: alice,
      botId: aliceBot,
      title: "private",
      archivedAt: null,
    });
    expect(await countMessages(harness.db, { threadId: aliceThread.id })).toBe(2);
    expect((await listThreads(alice, aliceBot)).map((thread) => thread.id)).toEqual([
      aliceThread.id,
    ]);
    // Alice sees nothing of Bob's either.
    expect((await api(alice, "GET", `/api/bots/${bobBot}/threads`)).status).toBe(404);
    expect((await listThreads(bob, bobBot)).map((thread) => thread.id)).toEqual([bobThread.id]);
  });

  test("unknown ids and ids that are not uuids answer 404, never 500", async () => {
    const userId = await makeActor();
    const botX = await createBot(userId, "X");
    const ghost = crypto.randomUUID();

    for (const id of [ghost, "not-a-uuid", "echo"]) {
      expect((await api(userId, "GET", `/api/bots/${id}/threads`)).status).toBe(404);
      expect((await api(userId, "POST", `/api/bots/${id}/threads`, {})).status).toBe(404);
      expect((await api(userId, "PATCH", `/api/threads/${id}`, { title: "x" })).status).toBe(404);
      expect((await api(userId, "DELETE", `/api/threads/${id}`)).status).toBe(404);
      expect((await getMessages(harness.app, { userId, threadId: id })).status).toBe(404);
    }
    expect(await listThreads(userId, botX)).toEqual([]);
  });

  test("POST validates the body and rejects server-owned fields without creating a thread", async () => {
    const userId = await makeActor();
    const botX = await createBot(userId, "X");
    const botY = await createBot(userId, "Y");
    const bad: unknown[] = [
      { botId: botY },
      { userId: crypto.randomUUID() },
      { id: crypto.randomUUID() },
      { archivedAt: new Date().toISOString() },
      { title: "" },
      { title: "   " },
      { title: 42 },
      { title: "x".repeat(THREAD_TITLE_MAX_LENGTH + 1) },
    ];

    for (const body of bad) {
      const response = await api(userId, "POST", `/api/bots/${botX}/threads`, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    const notJson = await harness.app.request(`/api/bots/${botX}/threads`, {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: "{",
    });
    expect(notJson.status).toBe(400);
    expect(await listThreads(userId, botX)).toEqual([]);
    expect(await listThreads(userId, botY)).toEqual([]);
  });

  test("a new thread cannot be added to an archived bot, whose threads stay listed", async () => {
    const userId = await makeActor();
    const botX = await createBot(userId, "X");
    const existing = await createThread(userId, botX);
    expect((await api(userId, "DELETE", `/api/bots/${botX}`)).status).toBe(204);

    const response = await api(userId, "POST", `/api/bots/${botX}/threads`, {});

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "bot_archived" });
    expect((await listThreads(userId, botX)).map((thread) => thread.id)).toEqual([existing.id]);
  });

  test("PATCH renames the thread, trimming the title, and nothing else changes", async () => {
    const userId = await makeActor();
    const botX = await createBot(userId, "X");
    const created = await createThread(userId, botX, { title: "Before" });

    const response = await api(userId, "PATCH", `/api/threads/${created.id}`, {
      title: "  After  ",
    });

    expect(response.status).toBe(200);
    expect(((await response.json()) as { thread: ThreadJson }).thread).toMatchObject({
      id: created.id,
      botId: botX,
      title: "After",
    });
    expect((await listThreads(userId, botX))[0]).toMatchObject({ id: created.id, title: "After" });
  });

  test("PATCH rejects an empty or oversized title and fields other than title", async () => {
    const userId = await makeActor();
    const botX = await createBot(userId, "X");
    const botY = await createBot(userId, "Y");
    const created = await createThread(userId, botX, { title: "Keep" });
    const bad: unknown[] = [
      {},
      { title: "" },
      { title: "x".repeat(THREAD_TITLE_MAX_LENGTH + 1) },
      { title: "ok", botId: botY },
      { botId: botY },
      { archivedAt: null },
    ];

    for (const body of bad) {
      const response = await api(userId, "PATCH", `/api/threads/${created.id}`, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(await threadRow(created.id)).toMatchObject({ title: "Keep", botId: botX });
  });

  test("DELETE archives: gone from the list, history kept, idempotent, no more runs or renames", async () => {
    const userId = await makeActor();
    const botX = await createBot(userId, "X");
    const created = await createThread(userId, botX, { title: "Doomed" });
    await (await sendMessage(userId, botX, created.id, "remember me")).text();

    expect((await api(userId, "DELETE", `/api/threads/${created.id}`)).status).toBe(204);
    const archivedAt = (await threadRow(created.id))?.archivedAt;
    expect(archivedAt).toBeInstanceOf(Date);
    expect(await listThreads(userId, botX)).toEqual([]);

    // Second DELETE: still 204 and the archive time does not move.
    expect((await api(userId, "DELETE", `/api/threads/${created.id}`)).status).toBe(204);
    expect((await threadRow(created.id))?.archivedAt?.toISOString()).toBe(archivedAt?.toISOString());

    // The conversation stays in the database and readable; it takes no new input.
    expect(await countMessages(harness.db, { threadId: created.id })).toBe(2);
    expect((await getMessages(harness.app, { userId, threadId: created.id })).status).toBe(200);
    const run = await sendMessage(userId, botX, created.id, "are you there?");
    expect(run.status).toBe(409);
    expect(await run.json()).toEqual({ error: "thread_archived" });
    expect(await countMessages(harness.db, { threadId: created.id })).toBe(2);
    const rename = await api(userId, "PATCH", `/api/threads/${created.id}`, { title: "Back" });
    expect(rename.status).toBe(409);
    expect((await threadRow(created.id))?.title).toBe("Doomed");
  });

  test("deleting one thread leaves the others of the bot and of other bots alone", async () => {
    const userId = await makeActor();
    const botX = await createBot(userId, "X");
    const botY = await createBot(userId, "Y");
    const keepX = await createThread(userId, botX);
    const dropX = await createThread(userId, botX);
    const onY = await createThread(userId, botY);

    await api(userId, "DELETE", `/api/threads/${dropX.id}`);

    expect((await listThreads(userId, botX)).map((thread) => thread.id)).toEqual([keepX.id]);
    expect((await listThreads(userId, botY)).map((thread) => thread.id)).toEqual([onY.id]);
    const live = await harness.db
      .select()
      .from(threads)
      .where(and(eq(threads.userId, userId), eq(threads.botId, botX)));
    expect(live).toHaveLength(2);
  });
});
