import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { MessageRepository } from "@assistant-ui/core/internal";
import { countMessages, deleteUsersByIds, threads } from "@ownbot/db";
import { createThreadListAdapter } from "../../../apps/web/src/lib/threads/thread-list-adapter.js";
import { rowToThreadMessage } from "@ownbot/client-core";
import { createHistoryAdapter } from "../../../apps/web/src/runtime/history-adapter.js";
import { actAs, routeFetchToApp } from "./app-fetch.ts";
import {
  type AgentHarness,
  createAgentHarness,
  postRun,
  readSseEvents,
  runBody,
  seedActor,
  asUser,
} from "./harness.ts";

const enabled = process.env.VERIFY_DATABASE === "1";

describe.skipIf(!enabled)("thread list adapter against the real server", () => {
  let harness: AgentHarness;
  const actors: string[] = [];

  beforeAll(() => {
    harness = createAgentHarness();
  });

  beforeEach(() => {
    routeFetchToApp(harness.app);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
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

  async function makeBot(userId: string, name: string): Promise<string> {
    const response = await harness.app.request("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: JSON.stringify({ name }),
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { bot: { id: string } }).bot.id;
  }

  async function threadRow(threadId: string) {
    const [row] = await harness.db.select().from(threads).where(eq(threads.id, threadId));
    return row;
  }

  async function say(userId: string, botId: string, threadId: string, text: string) {
    const response = await postRun(harness.app, {
      userId,
      botId,
      body: runBody({
        threadId,
        messages: [{ id: crypto.randomUUID(), role: "user", content: text }],
      }),
    });
    expect(response.status).toBe(200);
    await readSseEvents(response);
  }

  test("list() returns only the adapter's bot: a thread of bot X never appears under bot Y", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botX = await makeBot(userId, "X");
    const botY = await makeBot(userId, "Y");
    const onX = (await createThreadListAdapter(botX).initialize("local-1")).remoteId;
    const onY = (await createThreadListAdapter(botY).initialize("local-2")).remoteId;

    const listedX = (await createThreadListAdapter(botX).list()).threads;
    const listedY = (await createThreadListAdapter(botY).list()).threads;

    expect(listedX.map((thread) => thread.remoteId)).toEqual([onX]);
    expect(listedY.map((thread) => thread.remoteId)).toEqual([onY]);
    expect(listedX[0]).toMatchObject({ status: "regular" });
  });

  test("initialize() (New chat) attaches the thread to the adapter's bot and returns the server id", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botX = await makeBot(userId, "X");
    const botY = await makeBot(userId, "Y");

    const { remoteId } = await createThreadListAdapter(botY).initialize("__LOCALID_abc");

    expect(remoteId).toMatch(/^[0-9a-f-]{36}$/);
    expect(remoteId).not.toBe("__LOCALID_abc");
    expect(await threadRow(remoteId)).toMatchObject({ userId, botId: botY, title: null });
    expect((await createThreadListAdapter(botX).list()).threads).toEqual([]);
  });

  test("list() orders by recent activity and carries titles", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botX = await makeBot(userId, "X");
    const adapter = createThreadListAdapter(botX);
    const first = (await adapter.initialize("a")).remoteId;
    const second = (await adapter.initialize("b")).remoteId;
    await adapter.rename(first, "Named");
    // Activity in the first thread makes it the most recent.
    await say(userId, botX, first, "ping");

    const listed = (await adapter.list()).threads;

    expect(listed.map((thread) => thread.remoteId)).toEqual([first, second]);
    expect(listed[0]?.title).toBe("Named");
    expect(listed[1]?.title).toBeUndefined();
    expect(listed[0]?.lastMessageAt).toBeInstanceOf(Date);
  });

  test("fetch() finds a thread of this bot and refuses one of another bot", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botX = await makeBot(userId, "X");
    const botY = await makeBot(userId, "Y");
    const onX = (await createThreadListAdapter(botX).initialize("a")).remoteId;

    expect((await createThreadListAdapter(botX).fetch(onX)).remoteId).toBe(onX);
    await expect(createThreadListAdapter(botY).fetch(onX)).rejects.toThrow(/not found/);
    await expect(createThreadListAdapter(botX).fetch(crypto.randomUUID())).rejects.toThrow(
      /not found/,
    );
  });

  test("rename() and delete() reach the server; delete archives and keeps the history", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botX = await makeBot(userId, "X");
    const adapter = createThreadListAdapter(botX);
    const { remoteId } = await adapter.initialize("a");
    await say(userId, botX, remoteId, "keep this");

    await adapter.rename(remoteId, "Renamed");
    expect((await threadRow(remoteId))?.title).toBe("Renamed");

    await adapter.delete(remoteId);
    expect((await adapter.list()).threads).toEqual([]);
    expect((await threadRow(remoteId))?.archivedAt).toBeInstanceOf(Date);
    expect(await countMessages(harness.db, { threadId: remoteId })).toBe(2);
    // The server answers a second delete with 204, so archive() after delete is harmless too.
    await adapter.archive(remoteId);
  });

  test("rename() rejects when the server refuses, instead of pretending it worked", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botX = await makeBot(userId, "X");
    const adapter = createThreadListAdapter(botX);
    const { remoteId } = await adapter.initialize("a");
    await adapter.delete(remoteId);

    await expect(adapter.rename(remoteId, "too late")).rejects.toThrow(/409/);
    expect(adapter.unarchive).toBeTypeOf("function");
    await expect(adapter.unarchive!(remoteId)).rejects.toThrow(/not supported/);
  });

  /** The text a generateTitle() stream carries. */
  async function streamedText(stream: ReadableStream<unknown>): Promise<string> {
    const reader = stream.getReader();
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text;
      const chunk = value as { type?: string; textDelta?: string };
      if (chunk.type === "text-delta") text += chunk.textDelta ?? "";
    }
  }

  test("the server titles a chat from its first message; generateTitle() shows that title and writes nothing", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botX = await makeBot(userId, "X");
    const adapter = createThreadListAdapter(botX);
    const { remoteId } = await adapter.initialize("a");
    expect(await threadRow(remoteId)).toMatchObject({ title: null, titleSource: null });
    await say(userId, botX, remoteId, "Plan a trip to Hue");
    expect(await threadRow(remoteId)).toMatchObject({ title: "Plan a trip to Hue", titleSource: "first_message" });
    const rows = await (
      await harness.app.request(`/api/threads/${remoteId}/messages`, {
        headers: { ...asUser(userId) },
      })
    ).json();
    const messages = (
      rows as { messages: Array<{ id: string; role: "user" | "assistant"; content: string; createdAt: string }> }
    ).messages.map((row) => rowToThreadMessage({ ...row, createdAt: new Date(row.createdAt) }));
    const before = await threadRow(remoteId);

    expect(await streamedText(await adapter.generateTitle(remoteId, messages))).toBe("Plan a trip to Hue");

    // No PATCH: the title stays the server's first-message one, which a generated title may replace.
    expect(await threadRow(remoteId)).toEqual(before);
    expect((await adapter.list()).threads.map((thread) => thread.title)).toEqual(["Plan a trip to Hue"]);
  });

  test("generateTitle() streams and writes nothing when there is no text to title", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botX = await makeBot(userId, "X");
    const adapter = createThreadListAdapter(botX);
    const { remoteId } = await adapter.initialize("a");

    expect(await streamedText(await adapter.generateTitle(remoteId, []))).toBe("");

    expect((await threadRow(remoteId))?.title).toBeNull();
  });

  test("another actor cannot list, create, fetch, rename or delete through a bot or thread id they know", async () => {
    const alice = await makeActor();
    const bob = await makeActor();
    actAs(alice);
    const aliceBot = await makeBot(alice, "Alice bot");
    const aliceAdapter = createThreadListAdapter(aliceBot);
    const { remoteId } = await aliceAdapter.initialize("a");
    await aliceAdapter.rename(remoteId, "private");

    actAs(bob);
    const asBob = createThreadListAdapter(aliceBot);
    await expect(asBob.list()).rejects.toThrow(/404/);
    await expect(asBob.initialize("x")).rejects.toThrow(/404/);
    await expect(asBob.fetch(remoteId)).rejects.toThrow();
    await expect(asBob.rename(remoteId, "hijacked")).rejects.toThrow(/404/);
    await expect(asBob.delete(remoteId)).rejects.toThrow(/404/);

    expect(await threadRow(remoteId)).toMatchObject({ title: "private", archivedAt: null });
    actAs(alice);
    expect((await aliceAdapter.list()).threads.map((thread) => thread.remoteId)).toEqual([remoteId]);
  });

  test("history of one thread never contains messages of another thread", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botX = await makeBot(userId, "X");
    const botY = await makeBot(userId, "Y");
    const first = (await createThreadListAdapter(botX).initialize("a")).remoteId;
    const second = (await createThreadListAdapter(botX).initialize("b")).remoteId;
    const other = (await createThreadListAdapter(botY).initialize("c")).remoteId;
    await say(userId, botX, first, "alpha question");
    await say(userId, botX, second, "beta question");
    await say(userId, botY, other, "gamma question");

    const texts = async (threadId: string): Promise<string[]> => {
      const loaded = await createHistoryAdapter({ threadId }).load();
      const repository = new MessageRepository();
      repository.import(loaded);
      return repository.getMessages().map((message) =>
        message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
      );
    };

    expect(await texts(first)).toEqual(["alpha question", "Echo: alpha question"]);
    expect(await texts(second)).toEqual(["beta question", "Echo: beta question"]);
    expect(await texts(other)).toEqual(["gamma question", "Echo: gamma question"]);
    // Switching back and forth loads the same, unmixed history each time.
    expect(await texts(first)).toEqual(["alpha question", "Echo: alpha question"]);
  });

  test("a thread opened from the list loads the server's tree and head", async () => {
    const userId = await makeActor();
    actAs(userId);
    const botId = await makeBot(userId, "Tree");
    const { remoteId } = await createThreadListAdapter(botId).initialize("t");
    await say(userId, botId, remoteId, "first");
    await say(userId, botId, remoteId, "second");

    const loaded = await createHistoryAdapter({ threadId: remoteId }).load();
    const ids = loaded.messages.map((item) => item.message.id);
    expect(loaded.messages.map((item) => item.parentId)).toEqual([null, ids[0], ids[1], ids[2]]);
    expect(loaded.headId).toBe(ids[3]);
    expect(loaded.headId).toBe((await threadRow(remoteId))?.headMessageId);
  });
});
