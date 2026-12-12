import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { REACTION_EMOJIS } from "@ownbot/contracts";
import { deleteUsersByIds, messageReactions } from "@ownbot/db";
import {
  type AgentHarness,
  createAgentHarness,
  getMessages,
  postRun,
  runBody,
  seedActor,
  asUser,
} from "@ownbot/testkit";

const enabled = process.env.VERIFY_DATABASE === "1";
const THUMBS_UP = "\u{1F44D}";
const HEART = "\u2764\uFE0F";
const PARTY = "\u{1F389}";

interface ReactionJson {
  emoji: string;
  count: number;
  reacted: boolean;
}

interface MessageJson {
  id: string;
  role: string;
  reactions: ReactionJson[];
}

describe.skipIf(!enabled)("message reactions API", () => {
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

  /** A new thread on a new bot holding one user message with `messageId` and the echo reply. */
  async function chat(userId: string, messageId: string = crypto.randomUUID()) {
    const created = await api(userId, "POST", "/api/bots", { name: "bot" });
    const botId = ((await created.json()) as { bot: { id: string } }).bot.id;
    const threadId = crypto.randomUUID();
    const run = await postRun(harness.app, {
      userId,
      botId,
      body: runBody({ threadId, messages: [{ id: messageId, role: "user", content: "hi" }] }),
    });
    expect(run.status).toBe(200);
    await run.text();
    return { threadId, messageId };
  }

  function reactionsPath(threadId: string, messageId: string, emoji?: string): string {
    const base = `/api/threads/${threadId}/messages/${encodeURIComponent(messageId)}/reactions`;
    return emoji === undefined ? base : `${base}/${encodeURIComponent(emoji)}`;
  }

  function react(userId: string, threadId: string, messageId: string, emoji: unknown) {
    return api(userId, "POST", reactionsPath(threadId, messageId), { emoji });
  }

  function unreact(userId: string, threadId: string, messageId: string, emoji: string) {
    return api(userId, "DELETE", reactionsPath(threadId, messageId, emoji));
  }

  async function messagesOf(userId: string, threadId: string): Promise<MessageJson[]> {
    const response = await getMessages(harness.app, { userId, threadId });
    expect(response.status).toBe(200);
    return ((await response.json()) as { messages: MessageJson[] }).messages;
  }

  async function storedReactions(threadId: string) {
    return harness.db
      .select({ messageId: messageReactions.messageId, emoji: messageReactions.emoji })
      .from(messageReactions)
      .where(eq(messageReactions.threadId, threadId))
      .orderBy(messageReactions.messageId, messageReactions.emoji);
  }

  test("POST adds and DELETE removes, both idempotent, answering with the message's reactions", async () => {
    const userId = await makeActor();
    const { threadId, messageId } = await chat(userId);

    const first = await react(userId, threadId, messageId, HEART);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("application/json");
    expect(await first.text()).toBe(JSON.stringify({ reactions: [{ emoji: HEART, count: 1, reacted: true }] }));
    const again = await react(userId, threadId, messageId, HEART);
    expect(await again.json()).toEqual({ reactions: [{ emoji: HEART, count: 1, reacted: true }] });
    const second = await react(userId, threadId, messageId, PARTY);
    expect(await second.json()).toEqual({
      reactions: [
        { emoji: HEART, count: 1, reacted: true },
        { emoji: PARTY, count: 1, reacted: true },
      ],
    });

    const removed = await unreact(userId, threadId, messageId, HEART);
    expect(removed.status).toBe(200);
    expect(await removed.text()).toBe(JSON.stringify({ reactions: [{ emoji: PARTY, count: 1, reacted: true }] }));
    const removedAgain = await unreact(userId, threadId, messageId, HEART);
    expect(removedAgain.status).toBe(200);
    expect(await storedReactions(threadId)).toEqual([{ messageId, emoji: PARTY }]);
  });

  test("every allowed emoji works", async () => {
    const userId = await makeActor();
    const { threadId, messageId } = await chat(userId);
    for (const emoji of REACTION_EMOJIS) {
      expect((await react(userId, threadId, messageId, emoji)).status, emoji).toBe(200);
    }
    for (const emoji of REACTION_EMOJIS) {
      expect((await unreact(userId, threadId, messageId, emoji)).status, emoji).toBe(200);
    }
    expect(await storedReactions(threadId)).toEqual([]);
  });

  test("GET messages carries per-message counts and whether the actor reacted", async () => {
    const userId = await makeActor();
    const { threadId, messageId } = await chat(userId);
    await react(userId, threadId, messageId, THUMBS_UP);

    const [userMessage, reply] = await messagesOf(userId, threadId);
    expect(userMessage).toMatchObject({
      id: messageId,
      role: "user",
      reactions: [{ emoji: THUMBS_UP, count: 1, reacted: true }],
    });
    expect(reply).toMatchObject({ role: "assistant", reactions: [] });

    await react(userId, threadId, reply!.id, PARTY);
    expect((await messagesOf(userId, threadId))[1]?.reactions).toEqual([
      { emoji: PARTY, count: 1, reacted: true },
    ]);
  });

  test("two actors: Bob cannot add, remove or see reactions on Alice's messages", async () => {
    const alice = await makeActor();
    const bob = await makeActor();
    const { threadId, messageId } = await chat(alice);
    await react(alice, threadId, messageId, HEART);
    const bobs = await chat(bob);

    for (const response of [
      await react(bob, threadId, messageId, PARTY),
      await react(bob, threadId, messageId, HEART),
      await unreact(bob, threadId, messageId, HEART),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
    expect((await getMessages(harness.app, { userId: bob, threadId })).status).toBe(404);
    // Alice's message id under Bob's own thread is not Alice's message either.
    expect((await react(bob, bobs.threadId, messageId, PARTY)).status).toBe(404);

    expect(await storedReactions(threadId)).toEqual([{ messageId, emoji: HEART }]);
    expect((await messagesOf(alice, threadId))[0]?.reactions).toEqual([
      { emoji: HEART, count: 1, reacted: true },
    ]);
  });

  test("the same message id in two threads gets separate reactions", async () => {
    const userId = await makeActor();
    const shared = "shared-message-id";
    const one = await chat(userId, shared);
    const two = await chat(userId, shared);

    await react(userId, one.threadId, shared, HEART);
    expect((await messagesOf(userId, one.threadId))[0]?.reactions).toHaveLength(1);
    expect((await messagesOf(userId, two.threadId))[0]?.reactions).toEqual([]);

    await unreact(userId, two.threadId, shared, HEART);
    expect(await storedReactions(one.threadId)).toEqual([{ messageId: shared, emoji: HEART }]);
  });

  test("an archived thread stays readable, with its reactions, but takes no changes (409)", async () => {
    const userId = await makeActor();
    const { threadId, messageId } = await chat(userId);
    await react(userId, threadId, messageId, HEART);
    expect((await api(userId, "DELETE", `/api/threads/${threadId}`)).status).toBe(204);

    for (const response of [
      await react(userId, threadId, messageId, PARTY),
      await unreact(userId, threadId, messageId, HEART),
    ]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "thread_archived" });
    }
    expect((await messagesOf(userId, threadId))[0]?.reactions).toEqual([
      { emoji: HEART, count: 1, reacted: true },
    ]);
  });

  test("unknown emoji and malformed bodies are 400 and write nothing", async () => {
    const userId = await makeActor();
    const { threadId, messageId } = await chat(userId);
    // "\u2764" is the heart without its variation selector: a different string.
    const badEmoji = ["\u{1F921}", "\u2764", "", " ", `${THUMBS_UP}${THUMBS_UP}`, "+1", "<b>"];

    for (const emoji of badEmoji) {
      const response = await react(userId, threadId, messageId, emoji);
      expect(response.status, emoji).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe("invalid_body");
    }
    for (const body of [{}, { emoji: 1 }, { emoji: HEART, userId }, { emoji: HEART, threadId }]) {
      const response = await api(userId, "POST", reactionsPath(threadId, messageId), body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    for (const emoji of ["\u{1F921}", "\u2764", "x"]) {
      const response = await unreact(userId, threadId, messageId, emoji);
      expect(response.status, emoji).toBe(400);
      expect(await response.json()).toEqual({ error: "unknown_emoji" });
    }
    expect(await storedReactions(threadId)).toEqual([]);
  });

  test("unknown messages and threads, and ids that are not uuids, answer 404", async () => {
    const userId = await makeActor();
    const { threadId, messageId } = await chat(userId);

    expect((await react(userId, threadId, "no-such-message", HEART)).status).toBe(404);
    expect((await react(userId, crypto.randomUUID(), messageId, HEART)).status).toBe(404);
    expect((await react(userId, "not-a-uuid", messageId, HEART)).status).toBe(404);
    expect((await react(userId, threadId, "a\u0000b", HEART)).status).toBe(404);
    expect((await unreact(userId, threadId, "no-such-message", HEART)).status).toBe(404);
    // Reactions require the thread ID as part of the route so the message is scoped to its thread.
    expect(
      (await api(userId, "POST", `/api/messages/${messageId}/reactions`, { emoji: HEART })).status,
    ).toBe(404);
    expect(await storedReactions(threadId)).toEqual([]);
  });

  test("message ids with URL-special characters are addressed by their encoded form", async () => {
    const userId = await makeActor();
    const odd = "a/b?c#d%e f";
    const { threadId } = await chat(userId, odd);

    expect((await react(userId, threadId, odd, HEART)).status).toBe(200);
    expect(await storedReactions(threadId)).toEqual([{ messageId: odd, emoji: HEART }]);
    expect((await unreact(userId, threadId, odd, HEART)).status).toBe(200);
    expect(await storedReactions(threadId)).toEqual([]);
  });
});
