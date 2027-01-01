import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq, sql } from "drizzle-orm";
import { BotsResponseSchema, ThreadHistoryResponseSchema, ThreadPageSchema, ThreadReadPositionSchema, ThreadResponseSchema, ThreadsResponseSchema } from "@ownbot/contracts";
import { appendMessages, createThread, deleteUsersByIds, setFirstMessageTitle, setGeneratedTitle, threads } from "@ownbot/db";
import { type AgentHarness, asUser, createAgentHarness, seedActor } from "@ownbot/testkit";

const enabled = process.env.VERIFY_DATABASE === "1";

/** The chat sidebar's list of every bot's chats, and one chat by id. */
describe.skipIf(!enabled)("GET /api/threads and GET /api/threads/:id", () => {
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

  async function bot(userId: string, name: string): Promise<string> {
    const response = await api(userId, "POST", "/api/bots", { name });
    expect(response.status).toBe(201);
    return ((await response.json()) as { bot: { id: string } }).bot.id;
  }

  /** A titled thread whose last activity and change are `minutesAgo` minutes back (set directly, so the order is exact). */
  async function thread(userId: string, botId: string, title: string, minutesAgo: number): Promise<string> {
    const response = await api(userId, "POST", `/api/bots/${botId}/threads`, { title });
    expect(response.status).toBe(201);
    const id = ThreadResponseSchema.parse(await response.json()).thread.id;
    await setTimes(id, minutesAgo);
    return id;
  }

  /** The trigger moves changed_at on every activity write, so the fixture sets it in a second write. */
  async function setTimes(id: string, minutesAgo: number) {
    const at = new Date(Date.UTC(2030, 0, 1) - minutesAgo * 60_000);
    await harness.db.update(threads).set({ updatedAt: at }).where(eq(threads.id, id));
    await harness.db.update(threads).set({ changedAt: at }).where(eq(threads.id, id));
  }

  async function page(userId: string, query = ""): Promise<{ titles: string[]; nextCursor: string | null; ids: string[] }> {
    const response = await api(userId, "GET", `/api/threads${query}`);
    expect(response.status).toBe(200);
    const body = ThreadPageSchema.parse(await response.json());
    return { titles: body.threads.map((row) => row.title ?? ""), ids: body.threads.map((row) => row.id), nextCursor: body.nextCursor };
  }

  test("lists the actor's chats of every bot, newest activity first, and never another user's", async () => {
    const owner = await makeActor();
    const other = await makeActor();
    const research = await bot(owner, "Research");
    const writer = await bot(owner, "Writer");
    await thread(owner, research, "old research", 30);
    await thread(owner, writer, "new draft", 1);
    await thread(owner, research, "mid research", 10);
    await thread(other, await bot(other, "Theirs"), "not yours", 0);

    expect((await page(owner)).titles).toEqual(["new draft", "mid research", "old research"]);
    const listed = ThreadPageSchema.parse(await (await api(owner, "GET", "/api/threads")).json()).threads;
    expect(listed.map((row) => row.botId)).toEqual([writer, research, research]);
    expect((await page(other)).titles).toEqual(["not yours"]);
  });

  test("pages by keyset: no row is repeated or skipped and the last page has no cursor", async () => {
    const owner = await makeActor();
    const botId = await bot(owner, "Pager");
    for (let index = 0; index < 5; index += 1) await thread(owner, botId, `chat ${index}`, index);
    // Two chats with the same activity time are still ordered, by id.
    await thread(owner, botId, "tie a", 7);
    await thread(owner, botId, "tie b", 7);

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const result = await page(owner, `?limit=3${cursor ? `&cursor=${cursor}` : ""}`);
      expect(result.ids.length).toBeLessThanOrEqual(3);
      seen.push(...result.ids);
      cursor = result.nextCursor;
      pages += 1;
    } while (cursor !== null);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(7);
    expect(seen).toEqual((await page(owner, "?limit=100")).ids);
  });

  test("leaves out archived chats and every chat of an archived bot", async () => {
    const owner = await makeActor();
    const kept = await bot(owner, "Kept");
    const gone = await bot(owner, "Gone");
    await thread(owner, kept, "kept chat", 2);
    const archived = await thread(owner, kept, "archived chat", 1);
    await thread(owner, gone, "chat of an archived bot", 0);
    expect((await api(owner, "DELETE", `/api/threads/${archived}`)).status).toBe(204);
    expect((await api(owner, "DELETE", `/api/bots/${gone}`)).status).toBe(204);
    expect((await page(owner)).titles).toEqual(["kept chat"]);
  });

  test("returns only the actor's chats newer than changedSince, including newly archived chats", async () => {
    const owner = await makeActor();
    const other = await makeActor();
    const botId = await bot(owner, "Delta");
    const changedSince = new Date(Date.UTC(2030, 0, 1) - 5 * 60_000).toISOString();
    await thread(owner, botId, "Old", 10);
    await thread(owner, botId, "Exactly at the watermark", 5);
    const changed = await thread(owner, botId, "Newer", 0);
    const archived = await thread(owner, botId, "Archived", 1);
    await harness.db.update(threads).set({ archivedAt: new Date() }).where(eq(threads.id, archived));
    await setTimes(archived, 1);
    await thread(other, await bot(other, "Foreign"), "Foreign newer", 0);

    const query = `?changedSince=${encodeURIComponent(changedSince)}&limit=1`;
    const response = await api(owner, "GET", `/api/threads${query}`);
    expect(response.status).toBe(200);
    const first = ThreadPageSchema.parse(await response.json());
    expect(first.syncedAt).toEqual(expect.any(String));
    expect(first.threads.map(({ id }) => id)).toEqual([changed]);
    expect(first.nextCursor).toBe(changed);
    const second = await api(owner, "GET", `/api/threads${query}&cursor=${first.nextCursor}`);
    expect(second.status).toBe(200);
    expect(ThreadPageSchema.parse(await second.json())).toMatchObject({
      threads: [{ id: archived, archivedAt: expect.any(String) }], nextCursor: null,
    });
  });

  /** The database clock, as a sync watermark: rows written before this call are not newer than it. */
  async function dbNow(): Promise<string> {
    const [row] = await harness.db.execute<{ now: string }>(sql`select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as now`);
    return row!.now;
  }

  async function delta(userId: string, since: string) {
    const response = await api(userId, "GET", `/api/threads?changedSince=${encodeURIComponent(since)}&limit=100`);
    expect(response.status).toBe(200);
    return ThreadPageSchema.parse(await response.json());
  }

  test("a first-message or generated title reaches the delta without moving the chat", async () => {
    const owner = await makeActor();
    const botId = await bot(owner, "Titles");
    const chat = await createThread(harness.db, { userId: owner, botId });
    await harness.db.update(threads).set({ updatedAt: new Date("2026-01-01T00:00:00Z") }).where(eq(threads.id, chat.id));
    let since = await dbNow();
    expect((await delta(owner, since)).threads).toEqual([]);
    expect(await setFirstMessageTitle(harness.db, { threadId: chat.id, userId: owner, title: "Xin chào" })).toBe(true);
    expect((await delta(owner, since)).threads).toMatchObject([{ id: chat.id, title: "Xin chào", updatedAt: "2026-01-01T00:00:00.000Z" }]);
    since = await dbNow();
    expect(await setGeneratedTitle(harness.db, { threadId: chat.id, userId: owner, title: "Greeting" })).toBe(true);
    expect((await delta(owner, since)).threads).toMatchObject([{ id: chat.id, title: "Greeting", updatedAt: "2026-01-01T00:00:00.000Z" }]);
  });

  test("a chat hidden by archiving its bot comes back from the delta as removed, without its record", async () => {
    const owner = await makeActor();
    const kept = await bot(owner, "Kept");
    const gone = await bot(owner, "Archived later");
    await createThread(harness.db, { userId: owner, botId: kept });
    const hidden = await createThread(harness.db, { userId: owner, botId: gone });
    const since = await dbNow();
    expect((await api(owner, "DELETE", `/api/bots/${gone}`)).status).toBe(204);
    expect(await delta(owner, since)).toMatchObject({ threads: [], removed: [hidden.id] });
  });

  test("another user's cursor gives that user nothing of the owner's", async () => {
    const owner = await makeActor();
    const other = await makeActor();
    const botId = await bot(owner, "Mine");
    await thread(owner, botId, "first", 1);
    const second = await thread(owner, botId, "second", 2);
    await thread(other, await bot(other, "Theirs"), "theirs", 3);
    // The owner's thread id as a cursor resolves within the other user's threads only: no rows.
    expect((await page(other, `?cursor=${second}`)).ids).toEqual([]);
  });

  test("rejects unknown or malformed query parameters with 400, including a userId", async () => {
    const owner = await makeActor();
    for (const query of ["?userId=00000000-0000-4000-8000-000000000000", "?limit=0", "?limit=101", "?limit=abc", "?cursor=not-a-uuid", "?changedSince=not-a-date"]) {
      const response = await api(owner, "GET", `/api/threads${query}`);
      expect(response.status, query).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_query" });
    }
  });

  test("GET /api/threads/:id returns the chat with its bot; malformed, missing and foreign ids are the same 404", async () => {
    const owner = await makeActor();
    const other = await makeActor();
    const botId = await bot(owner, "Mine");
    const id = await thread(owner, botId, "mine", 0);

    const response = await api(owner, "GET", `/api/threads/${id.toUpperCase()}`);
    expect(response.status).toBe(200);
    expect(ThreadResponseSchema.parse(await response.json()).thread).toMatchObject({ id, botId, title: "mine", archivedAt: null });

    for (const [userId, path] of [[owner, "/api/threads/not-a-uuid"], [owner, `/api/threads/${crypto.randomUUID()}`], [other, `/api/threads/${id}`]] as const) {
      const hidden = await api(userId, "GET", path);
      expect(hidden.status, path).toBe(404);
      expect(await hidden.json()).toEqual({ error: "not_found" });
    }
  });

  test("both lists and the bot count use the displayed cursor without moving the chat", async () => {
    const owner = await makeActor();
    const botId = await bot(owner, "Unread");
    const id = await thread(owner, botId, "Sample chat", 10);
    const scope = { userId: owner, threadId: id };
    const path = `/api/threads/${id}`;
    const read = async (seq: number) => ThreadReadPositionSchema.parse(await (await api(owner, "POST", `${path}/read-state`, { action: "read", seq })).json());
    const counts = async () => {
      const { bots } = BotsResponseSchema.parse(await (await api(owner, "GET", "/api/bots")).json());
      return bots.find((row) => row.id === botId)?.unreadChats;
    };
    const { createdAt } = await appendMessages(harness.db, {
      ...scope, parentId: null, createdAt: new Date(), messages: [{ id: "answer-one", role: "assistant", content: "First reply" }],
    });
    const older = ThreadHistoryResponseSchema.parse(await (await api(owner, "GET", `${path}/messages`)).json()).readPosition!;
    await appendMessages(harness.db, {
      ...scope, parentId: "answer-one", createdAt, messages: [{ id: "answer-two", role: "assistant", content: "Second reply" }],
    });
    const later = ThreadHistoryResponseSchema.parse(await (await api(owner, "GET", `${path}/messages`)).json()).readPosition!;
    const newerChat = await thread(owner, botId, "Another chat", 0);
    const before = ThreadPageSchema.parse(await (await api(owner, "GET", "/api/threads")).json()).threads;
    expect(before.map((row) => [row.id, row.unread])).toEqual([[newerChat, false], [id, true]]);
    expect(await counts()).toBe(1);
    expect(await read(older.seq)).toEqual(later);
    expect(await read(later.seq)).toEqual({ ...later, unread: false });
    expect(await read(older.seq)).toEqual({ ...later, unread: false });
    expect(await counts()).toBe(0);
    expect((await api(owner, "POST", `${path}/read-state`, { action: "read", seq: later.seq + 1 })).status).toBe(400);
    const manual = ThreadReadPositionSchema.parse(await (await api(owner, "POST", `${path}/read-state`, { action: "unread" })).json());
    expect(manual).toEqual({ seq: manual.seq, manualUnreadSeq: manual.seq, unread: true });
    expect(manual.seq).toBeGreaterThan(later.seq);
    expect(await read(later.seq)).toEqual(manual);
    expect(await counts()).toBe(1);
    const perBot = ThreadsResponseSchema.parse(await (await api(owner, "GET", `/api/bots/${botId}/threads`)).json()).threads;
    expect(perBot.map((row) => [row.id, row.unread])).toEqual([[newerChat, false], [id, true]]);
    expect(ThreadPageSchema.parse(await (await api(owner, "GET", "/api/threads")).json()).threads).toEqual(before);
  });

  test("read mutations hide malformed, missing and foreign chats and validate positions", async () => {
    const owner = await makeActor();
    const other = await makeActor();
    const id = await thread(owner, await bot(owner, "Private"), "Private chat", 0);
    for (const action of [{ action: "unread" }, { action: "read", seq: 0 }, { action: "read", seq: -1 }]) {
      for (const [actor, candidate] of [[owner, "invalid"], [owner, crypto.randomUUID()], [other, id]] as const) {
        const reply = await api(actor, "POST", `/api/threads/${candidate}/read-state`, action);
        expect(reply.status).toBe(404);
        expect(await reply.json()).toEqual({ error: "not_found" });
      }
    }
    for (const seq of [-1, 0.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
      expect((await api(owner, "POST", `/api/threads/${id}/read-state`, { action: "read", seq })).status).toBe(400);
    }
  });
});
