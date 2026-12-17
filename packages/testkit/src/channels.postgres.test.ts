import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { CHANNEL_MEMBER_MAX, ChannelHistorySchema, ChannelMessageSchema, ChannelPageSchema, ChannelRecordSchema } from "@ownbot/contracts";
import {
  archiveBot, backgroundJobs, botDeliveries, channelMembers, channelMessages, channels, createBot, events, jobOutbox, messages, runs, threads, updateBot, users,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { createApp } from "@ownbot/server";
import { createChannelService } from "@ownbot/runner/services/channels.ts";
import { asUser, seedActor } from "./harness.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("group channels: membership, shared history and postNote", () => {
  let scratch: ScratchDatabase;
  const userId: string = crypto.randomUUID();
  const otherId: string = crypto.randomUUID();
  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
    for (const id of [userId, otherId]) await seedActor(scratch.handle.db, id);
    await scratch.handle.db.update(users).set({ name: "Owner" }).where(eq(users.id, userId));
  });
  afterAll(async () => { await scratch?.drop(); });
  const db = () => scratch.handle.db;
  const app = () => createApp({ db: db() });
  const headers = (actor = userId) => ({ ...asUser(actor), "content-type": "application/json" });
  const bot = (name: string, owner = userId) => createBot(db(), { userId: owner, name });

  async function call(method: string, path: string, body?: unknown, actor = userId) {
    return app().request(path, { method, headers: headers(actor), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function newChannel(name = "Team", actor = userId) {
    const response = await call("POST", "/api/channels", { name }, actor);
    expect(response.status).toBe(201);
    return ChannelRecordSchema.parse(await response.json());
  }

  test("advances group read state only for the owner and hides invalid or foreign resource IDs", async () => {
    const group = await newChannel("Group read fixture");
    const root = `/api/channels/${group.id}`;
    const readPath = `${root}/read-state`;
    const posted = await call("POST", `${root}/messages`, { text: "Sample note" });
    expect(posted.status).toBe(201);
    const note = ChannelMessageSchema.parse(await posted.json());
    const messagePath = `${root}/messages/${note.id}`;
    expect(await (await call("GET", readPath)).json()).toEqual({ seq: note.seq, readSeq: 0, unread: false });
    expect(await (await call("GET", messagePath)).json()).toEqual(note);
    expect((await call("POST", readPath, { action: "read", seq: note.seq + 1 })).status).toBe(400);
    expect((await call("POST", readPath, { action: "unread" })).status).toBe(400);
    const marked = await call("POST", readPath, { action: "read", seq: note.seq });
    expect(marked.status).toBe(200);
    expect(await marked.json()).toEqual({ seq: note.seq, readSeq: note.seq, unread: false });
    expect((await call("GET", "/api/channels/unread-count")).status).toBe(200);

    for (const response of [await call("POST", readPath, {}, otherId), await call("GET", readPath, undefined, otherId),
      await call("POST", "/api/channels/malformed/read-state", {}),
      await call("POST", `/api/channels/${crypto.randomUUID()}/read-state`, {}),
      await call("GET", messagePath, undefined, otherId), await call("GET", `${root}/messages/malformed`),
      await call("GET", `${root}/messages/${crypto.randomUUID()}`)]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
  });
  /** Rows a post must never create: everything admission, dispatch or the worker would write. */
  async function executionRows() {
    const count = async (table: typeof runs | typeof jobOutbox | typeof backgroundJobs | typeof botDeliveries | typeof events | typeof messages | typeof threads) =>
      (await db().select().from(table)).length;
    return {
      runs: await count(runs), jobOutbox: await count(jobOutbox), backgroundJobs: await count(backgroundJobs),
      botDeliveries: await count(botDeliveries), events: await count(events), messages: await count(messages), threads: await count(threads),
    };
  }

  test("the owner creates a channel and manages its local bot members", async () => {
    const [writer, reviewer] = [await bot("Writer"), await bot("Reviewer")];
    const channel = await newChannel("  Launch  ");
    expect(channel).toMatchObject({ name: "Launch", members: [] });

    const added = ChannelRecordSchema.parse(await (await call("PUT", `/api/channels/${channel.id}/members/${writer.id}`)).json());
    expect(added.members.map((member) => member.botId)).toEqual([writer.id]);
    await call("PUT", `/api/channels/${channel.id}/members/${reviewer.id}`);
    // Adding a current member again changes nothing.
    const again = await call("PUT", `/api/channels/${channel.id}/members/${writer.id.toUpperCase()}`);
    expect(again.status).toBe(200);
    expect(ChannelRecordSchema.parse(await again.json()).members.map((member) => [member.botId, member.name])).toEqual([[writer.id, "Writer"], [reviewer.id, "Reviewer"]]);
    expect(await db().select().from(channelMembers).where(eq(channelMembers.channelId, channel.id))).toHaveLength(2);

    expect((await call("DELETE", `/api/channels/${channel.id}/members/${writer.id}`)).status).toBe(204);
    expect((await call("DELETE", `/api/channels/${channel.id}/members/${writer.id}`)).status).toBe(404);
    const read = ChannelRecordSchema.parse(await (await call("GET", `/api/channels/${channel.id}`)).json());
    expect(read.members.map((member) => member.botId)).toEqual([reviewer.id]);

    const listed = ChannelPageSchema.parse(await (await call("GET", "/api/channels?limit=1")).json());
    expect(listed.channels).toHaveLength(1);
    expect(listed.channels[0]!.id).toBe(channel.id);
  });

  test("admits a remote member and refuses archived, foreign and excess bots", async () => {
    const channel = await newChannel();
    const archived = await bot("Old");
    await archiveBot(db(), { userId, botId: archived.id });
    const remote = await createBot(db(), { userId, name: "Remote", runtimeKind: "agui_remote", runtimeEndpointUrl: "http://127.0.0.1:9/agent" });
    const foreign = await bot("Foreign", otherId);
    const put = (botId: string) => call("PUT", `/api/channels/${channel.id}/members/${botId}`);
    expect([(await put(archived.id)).status, await (await put(archived.id)).json()]).toEqual([409, { error: "bot_archived" }]);
    expect((await put(remote.id)).status).toBe(200);
    for (const target of [foreign.id, crypto.randomUUID(), "nope"]) expect([(await put(target)).status, await (await put(target)).json()]).toEqual([404, { error: "not_found" }]);

    for (let n = 1; n < CHANNEL_MEMBER_MAX; n++) expect((await put((await bot(`Member ${n}`)).id)).status).toBe(200);
    const over = await put((await bot("One too many")).id);
    expect([over.status, await over.json()]).toEqual([409, { error: "channel_member_limit" }]);
  });

  test("history is ordered and paged, and postNote writes only history with the server's author", async () => {
    const writer = await bot("Writer");
    const channel = await newChannel();
    await call("PUT", `/api/channels/${channel.id}/members/${writer.id}`);
    const before = await executionRows();

    const posted = [];
    for (const text of ["one", "two", "ba ✓ — tiếng Việt", "four", "five"]) {
      const response = await call("POST", `/api/channels/${channel.id}/messages`, { text });
      expect(response.status).toBe(201);
      posted.push(ChannelMessageSchema.parse(await response.json()));
    }
    expect(posted.map((message) => message.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(posted[0]!.author).toEqual({ kind: "person", userId, name: "Owner" });

    const page = async (query: string) => ChannelHistorySchema.parse(await (await call("GET", `/api/channels/${channel.id}/messages${query}`)).json());
    const newest = await page("?limit=2");
    expect(newest.messages.map((message) => message.text)).toEqual(["four", "five"]);
    const middle = await page(`?limit=2&before=${newest.olderCursor}`);
    expect(middle.messages.map((message) => message.text)).toEqual(["two", "ba ✓ — tiếng Việt"]);
    const oldest = await page(`?limit=2&before=${middle.olderCursor}`);
    expect([oldest.messages.map((message) => message.text), oldest.olderCursor]).toEqual([["one"], null]);
    expect((await page("")).messages.map((message) => message.id)).toEqual(posted.map((message) => message.id));

    // Concurrent posts take distinct, gapless sequence numbers.
    await Promise.all(Array.from({ length: 8 }, (_, n) => call("POST", `/api/channels/${channel.id}/messages`, { text: `burst ${n}` })));
    expect((await page("?limit=100")).messages.map((message) => message.seq)).toEqual(Array.from({ length: 13 }, (_, n) => n + 1));

    // The author is never a body field, and no post starts work for a bot.
    for (const body of [{ text: "spoof", author: { kind: "bot", botId: writer.id } }, { text: "spoof", botId: writer.id }, { text: "   " }, { text: "x".repeat(16_001) }]) {
      expect((await call("POST", `/api/channels/${channel.id}/messages`, body)).status).toBe(400);
    }
    expect((await call("GET", `/api/channels/${channel.id}/messages?before=0`)).status).toBe(400);
    expect(await executionRows()).toEqual(before);
  });

  test("another user reaches neither the channel nor its history", async () => {
    const mine = await bot("Mine");
    const channel = await newChannel();
    await call("PUT", `/api/channels/${channel.id}/members/${mine.id}`);
    await call("POST", `/api/channels/${channel.id}/messages`, { text: "private" });
    const theirs = await bot("Theirs", otherId);
    const notFound = { error: "not_found" };
    for (const id of [channel.id, crypto.randomUUID(), "nope"]) {
      for (const [method, path, body] of [
        ["GET", `/api/channels/${id}`],
        ["GET", `/api/channels/${id}/messages`],
        ["POST", `/api/channels/${id}/messages`, { text: "intrusion" }],
        ["PUT", `/api/channels/${id}/members/${theirs.id}`],
        ["DELETE", `/api/channels/${id}/members/${mine.id}`],
      ] as const) {
        const response = await call(method, path, body, otherId);
        expect([method, path, response.status, await response.json()]).toEqual([method, path, 404, notFound]);
      }
    }
    expect(ChannelPageSchema.parse(await (await call("GET", "/api/channels", undefined, otherId)).json()).channels.every((item) => item.id !== channel.id)).toBe(true);
    expect(await db().select().from(channelMessages).where(eq(channelMessages.channelId, channel.id))).toHaveLength(1);
    expect(await db().select().from(channelMembers).where(eq(channelMembers.channelId, channel.id))).toHaveLength(1);
  });

  test("a bot reads and posts only while it is an active member, and keeps its attribution after leaving", async () => {
    const service = createChannelService(db());
    const [member, outsider, archived] = [await bot("Member"), await bot("Outsider"), await bot("Archived")];
    const foreign = await bot("Foreign", otherId);
    const channel = await newChannel();
    for (const id of [member.id, archived.id]) await call("PUT", `/api/channels/${channel.id}/members/${id}`);
    const asBot = (botId: string, owner = userId) => ({ kind: "bot" as const, userId: owner, botId });
    const query = { limit: 50 };

    const note = await service.postNote(asBot(member.id), channel.id, "from the member");
    expect(note.author).toEqual({ kind: "bot", botId: member.id, name: "Member" });
    expect((await service.history(asBot(member.id), channel.id, query)).messages.map((message) => message.text)).toEqual(["from the member"]);

    const refused = { code: "not_found" };
    await expect(service.history(asBot(outsider.id), channel.id, query)).rejects.toMatchObject(refused);
    await expect(service.postNote(asBot(outsider.id), channel.id, "no")).rejects.toMatchObject(refused);
    await expect(service.history(asBot(foreign.id, otherId), channel.id, query)).rejects.toMatchObject(refused);
    await expect(service.history(asBot(member.id, otherId), channel.id, query)).rejects.toMatchObject(refused);

    await archiveBot(db(), { userId, botId: archived.id });
    await expect(service.history(asBot(archived.id), channel.id, query)).rejects.toMatchObject(refused);
    expect((await service.get(userId, channel.id)).members.map((item) => item.botId)).toEqual([member.id]);

    await db().update(channels).set({ name: "Renamed later" }).where(eq(channels.id, channel.id));
    await call("DELETE", `/api/channels/${channel.id}/members/${member.id}`);
    await expect(service.history(asBot(member.id), channel.id, query)).rejects.toMatchObject(refused);
    await expect(service.postNote(asBot(member.id), channel.id, "after removal")).rejects.toMatchObject(refused);
    const history = ChannelHistorySchema.parse(await (await call("GET", `/api/channels/${channel.id}/messages`)).json());
    expect(history.messages.map((message) => [message.text, message.author])).toEqual([["from the member", { kind: "bot", botId: member.id, name: "Member" }]]);
  });

  test("deleting the owner removes their channels, members and history", async () => {
    const ownerId = await seedActor(db());
    const member = await bot("Member", ownerId);
    const channel = await newChannel("Doomed", ownerId);
    await call("PUT", `/api/channels/${channel.id}/members/${member.id}`, undefined, ownerId);
    await createChannelService(db()).postNote({ kind: "bot", userId: ownerId, botId: member.id }, channel.id, "bye");
    await db().delete(users).where(eq(users.id, ownerId));
    expect(await db().select().from(channels).where(eq(channels.userId, ownerId))).toEqual([]);
    expect(await db().select().from(channelMembers).where(eq(channelMembers.userId, ownerId))).toEqual([]);
    expect(await db().select().from(channelMessages).where(eq(channelMessages.userId, ownerId))).toEqual([]);
  });

  test("a member that switches to a remote runtime keeps membership and channel access", async () => {
    const channel = await newChannel();
    const member = await bot("Local");
    const add = (botId: string) => call("PUT", `/api/channels/${channel.id}/members/${botId}`);
    expect((await add(member.id)).status).toBe(200);
    const service = createChannelService(db());
    const actor = { kind: "bot" as const, userId, botId: member.id };
    await updateBot(db(), { userId, botId: member.id, fields: { runtimeKind: "agui_remote", runtimeEndpointUrl: "http://127.0.0.1:9/agent" } });
    expect((await service.get(userId, channel.id)).members).toMatchObject([{ botId: member.id }]);
    await service.postNote(actor, channel.id, "remote note");
    expect((await service.history(actor, channel.id, { limit: 50 })).messages).toMatchObject([{ text: "remote note" }]);
    for (let index = 1; index < CHANNEL_MEMBER_MAX; index++) expect((await add((await bot(`Local ${index}`)).id)).status).toBe(200);
    expect((await add((await bot("Excess")).id)).status).toBe(409);
    await updateBot(db(), { userId, botId: member.id, fields: { runtimeKind: "cli", runtimeEndpointUrl: null } });
    expect((await service.history(actor, channel.id, { limit: 50 })).messages).toMatchObject([{ text: "remote note" }]);
    expect((await service.get(userId, channel.id)).members).toHaveLength(CHANNEL_MEMBER_MAX);
  });

  test("rejects NUL characters in channel names before writing to PostgreSQL", async () => {
    expect((await call("POST", "/api/channels", { name: "Team\0name" })).status).toBe(400);
  });

  test("the database requires the owner id for a person-authored message", async () => {
    const channel = await newChannel();
    await expect(db().insert(channelMessages).values({
      channelId: channel.id, userId, seq: 1, authorKind: "person", text: "Missing author",
    })).rejects.toMatchObject({ cause: { code: "23514", constraint_name: "channel_messages_author_check" } });
  });
});
