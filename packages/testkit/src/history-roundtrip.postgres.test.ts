import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MessageRepository } from "@assistant-ui/core/internal";
import { createHistoryAdapter } from "../../../apps/web/src/runtime/history-adapter.js";
import {
  type AgentHarness,
  createAgentHarness,
  getMessages,
  postRun,
  readSseEvents,
  runBody,
  seedActor,
  asUser,
} from "./harness.ts";
import {
  appendMessages,
  countMessages,
  deleteUsersByIds,
  getThreadForUser,
  loadMessages,
} from "@ownbot/db";

const enabled = process.env.VERIFY_DATABASE === "1";

describe.skipIf(!enabled)("history round-trip", () => {
  let harness: AgentHarness;
  const actors: string[] = [];

  beforeAll(() => {
    harness = createAgentHarness();
  });

  afterAll(async () => {
    if (!harness) return;
    if (actors.length > 0) {
      await deleteUsersByIds(harness.db, actors);
    }
    await harness.handle.close();
  });

  async function makeActor(): Promise<string> {
    const id = await seedActor(harness.db);
    actors.push(id);
    return id;
  }

  test("load -> import -> export round-trip preserves messages", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();

    const response = await postRun(harness.app, {
      userId,
      body: runBody({
        threadId,
        messages: [{ id: userMessageId, role: "user", content: "hello" }],
      }),
    });
    expect(response.status).toBe(200);
    await readSseEvents(response);

    const adapter = createHistoryAdapter({
      threadId,
      fetch: (input: string | URL | Request, init?: RequestInit) =>
        Promise.resolve(
          harness.app.request(input as string, {
            ...init,
            headers: { ...init?.headers, ...asUser(userId) },
          }),
        ),
    });

    const repo = await adapter.load();
    expect(repo.messages.length).toBe(2);

    const session = new MessageRepository();
    session.import(repo);
    const exported = session.export();

    expect(exported.messages.length).toBe(2);
    const userMsg = exported.messages.find((m: { message: { id: string } }) => m.message.id === userMessageId);
    const assistantMsg = exported.messages.find((m: { message: { role: string } }) => m.message.role === "assistant");
    expect(userMsg).toBeDefined();
    expect(assistantMsg).toBeDefined();
    expect(userMsg!.message.role).toBe("user");
    expect(assistantMsg!.message.role).toBe("assistant");

    const rows = await loadMessages(harness.db, { threadId, userId });
    expect(await countMessages(harness.db, { threadId })).toBe(2);
    expect(rows.filter((r) => r.id === userMessageId)).toHaveLength(1);
  });

  function adapterFor(userId: string, threadId: string) {
    return createHistoryAdapter({
      threadId,
      fetch: (input: string | URL | Request, init?: RequestInit) =>
        Promise.resolve(
          harness.app.request(input as string, {
            ...init,
            headers: { ...init?.headers, ...asUser(userId) },
          }),
        ),
    });
  }

  async function say(userId: string, threadId: string, id: string) {
    const response = await postRun(harness.app, {
      userId,
      body: runBody({ threadId, messages: [{ id, role: "user", content: `text of ${id}` }] }),
    });
    await readSseEvents(response);
  }

  test("the API serves each message's parent and the thread head, as stored", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    await say(userId, threadId, "u1");
    await say(userId, threadId, "u2");

    const response = await getMessages(harness.app, { userId, threadId });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    const text = await response.text();
    const body = JSON.parse(text) as {
      messages: Array<{ id: string; parentId: string | null }>;
      headId: string | null;
    };
    const rows = await loadMessages(harness.db, { threadId, userId });
    expect(body.messages.map((message) => [message.id, message.parentId])).toEqual(
      rows.map((row) => [row.id, row.parentId]),
    );
    expect(body.messages.map((message) => message.parentId)).toEqual([
      null,
      "u1",
      rows[1]!.id,
      "u2",
    ]);
    expect(body).toEqual({
      messages: rows.map((row, index) => ({
        id: row.id, parentId: row.parentId, runId: row.runId, role: row.role,
        content: index < 2 ? (index === 0 ? "text of u1" : "Echo: text of u1") : (index === 2 ? "text of u2" : "Echo: text of u2"),
        createdAt: row.createdAt.toISOString(), reactions: [],
      })),
      headId: rows[3]!.id, activeRun: null, queue: [],
      readPosition: { seq: expect.any(Number), manualUnreadSeq: 0, unread: true },
      readTarget: { kind: "message", id: rows[3]!.id },
    });
    expect(body.headId).toBe(rows[3]!.id);
    expect(body.headId).toBe((await getThreadForUser(harness.db, { threadId, userId }))?.headMessageId);
  });

  test("the adapter imports the server's branches: the active one ends at the server's head", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    await say(userId, threadId, "u1");
    const [firstReply] = (await loadMessages(harness.db, { threadId, userId })).filter(
      (row) => row.role === "assistant",
    );
    // A second reply to u1: a sibling of the first one,
    // and the new head. Chaining the list in order would wrongly hang it under the first reply.
    await appendMessages(harness.db, {
      threadId,
      userId,
      parentId: "u1",
      messages: [{ id: "u1-second-reply", role: "assistant", content: { text: "again" } }],
      createdAt: new Date(),
    });

    const loaded = await adapterFor(userId, threadId).load();
    expect(loaded.headId).toBe("u1-second-reply");
    expect(loaded.messages.map((item) => [item.message.id, item.parentId])).toEqual([
      ["u1", null],
      [firstReply!.id, "u1"],
      ["u1-second-reply", "u1"],
    ]);
    const session = new MessageRepository();
    session.import(loaded);
    expect(session.getMessages().map((message) => message.id)).toEqual(["u1", "u1-second-reply"]);
  });

  test("another user's thread is still 404, and loads as an empty history", async () => {
    const owner = await makeActor();
    const intruder = await makeActor();
    const threadId = crypto.randomUUID();
    await say(owner, threadId, "u1");

    expect((await getMessages(harness.app, { userId: intruder, threadId })).status).toBe(404);
    expect(await adapterFor(intruder, threadId).load()).toEqual({ headId: null, messages: [] });
  });

  test("load returns empty repo for unknown thread", async () => {
    const userId = await makeActor();
    const adapter = createHistoryAdapter({
      threadId: crypto.randomUUID(),
      fetch: (input: string | URL | Request, init?: RequestInit) =>
        Promise.resolve(
          harness.app.request(input as string, {
            ...init,
            headers: { ...init?.headers, ...asUser(userId) },
          }),
        ),
    });
    const repo = await adapter.load();
    expect(repo.messages).toEqual([]);
  });
});
