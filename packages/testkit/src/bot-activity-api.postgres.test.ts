import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { archiveThread, createThread, deleteUsersByIds, messages, threads } from "@ownbot/db";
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

interface BotJson {
  id: string;
  name: string;
  lastActivityAt: string | null;
  lastMessagePreview: string | null;
}

const T0 = Date.parse("2026-01-01T00:00:00Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

describe.skipIf(!enabled)("GET /api/bots last activity and preview", () => {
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

  async function listBots(userId: string): Promise<BotJson[]> {
    const response = await harness.app.request("/api/bots", { headers: { ...asUser(userId) } });
    expect(response.status).toBe(200);
    return ((await response.json()) as { bots: BotJson[] }).bots;
  }

  async function createBot(userId: string, name: string): Promise<string> {
    const response = await harness.app.request("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: JSON.stringify({ name }),
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { bot: BotJson }).bot.id;
  }

  async function botOf(userId: string, botId: string): Promise<BotJson> {
    const bot = (await listBots(userId)).find((candidate) => candidate.id === botId);
    expect(bot).toBeDefined();
    return bot!;
  }

  /** A thread with a given activity time and messages written at the given times. */
  async function seedThread(
    userId: string,
    botId: string,
    input: { updatedAt: Date; messages: Array<{ createdAt: Date; content: unknown; role?: string }> },
  ): Promise<string> {
    const thread = await createThread(harness.db, { userId, botId });
    await harness.db.update(threads).set({ updatedAt: input.updatedAt }).where(eq(threads.id, thread.id));
    for (const [index, message] of input.messages.entries()) {
      await harness.db.insert(messages).values({
        id: `m${index}`,
        threadId: thread.id,
        role: message.role ?? "assistant",
        content: message.content,
        createdAt: message.createdAt,
      });
    }
    return thread.id;
  }

  test("a bot with no chat has null activity and null preview", async () => {
    const userId = await makeActor();
    const botId = await createBot(userId, "Fresh");

    const bots = await listBots(userId);
    expect(bots).toHaveLength(2);
    for (const bot of bots) {
      expect(bot.lastActivityAt).toBeNull();
      expect(bot.lastMessagePreview).toBeNull();
    }
    expect((await botOf(userId, botId)).lastMessagePreview).toBeNull();
  });

  test("a chat without messages gives null, not the preview of an older chat", async () => {
    const userId = await makeActor();
    const botId = await createBot(userId, "Quiet");
    await seedThread(userId, botId, {
      updatedAt: at(1),
      messages: [{ createdAt: at(1), content: { text: "old chat" } }],
    });
    await createThread(harness.db, { userId, botId });

    const bot = await botOf(userId, botId);
    expect(bot.lastActivityAt).toBeNull();
    expect(bot.lastMessagePreview).toBeNull();
  });

  test("uses the latest message of the most recently active chat, and skips archived chats", async () => {
    const userId = await makeActor();
    const botId = await createBot(userId, "Busy");
    // The newer chat (by activity) holds an older message than the other chat: the chat the bot
    // opens decides, not the globally newest message.
    const olderChat = await seedThread(userId, botId, {
      updatedAt: at(10),
      messages: [
        { createdAt: at(8), content: { text: "older chat, first" } },
        { createdAt: at(30), content: { text: "older chat, last" } },
      ],
    });
    const newerChat = await seedThread(userId, botId, {
      updatedAt: at(20),
      messages: [
        { createdAt: at(11), content: { text: "newer chat, first" } },
        { createdAt: at(12), content: { text: "newer chat, last" } },
      ],
    });

    const first = await botOf(userId, botId);
    expect(first.lastMessagePreview).toBe("newer chat, last");
    expect(first.lastActivityAt).toBe(at(12).toISOString());

    await archiveThread(harness.db, { threadId: newerChat, userId });
    const second = await botOf(userId, botId);
    expect(second.lastMessagePreview).toBe("older chat, last");
    expect(second.lastActivityAt).toBe(at(30).toISOString());

    await archiveThread(harness.db, { threadId: olderChat, userId });
    const third = await botOf(userId, botId);
    expect(third.lastActivityAt).toBeNull();
    expect(third.lastMessagePreview).toBeNull();
  });

  test("each bot reports its own chats", async () => {
    const userId = await makeActor();
    const first = await createBot(userId, "First");
    const second = await createBot(userId, "Second");
    await seedThread(userId, first, {
      updatedAt: at(1),
      messages: [{ createdAt: at(1), content: { text: "from first" } }],
    });
    await seedThread(userId, second, {
      updatedAt: at(2),
      messages: [{ createdAt: at(2), content: { text: "from second" } }],
    });

    expect((await botOf(userId, first)).lastMessagePreview).toBe("from first");
    expect((await botOf(userId, second)).lastMessagePreview).toBe("from second");
    const seedBot = (await listBots(userId)).find((bot) => bot.name === "Assistant")!;
    expect(seedBot.lastMessagePreview).toBeNull();
  });

  test("the preview is one plain line of at most 120 characters", async () => {
    const userId = await makeActor();
    const botId = await createBot(userId, "Wordy");
    await seedThread(userId, botId, {
      updatedAt: at(1),
      messages: [
        { createdAt: at(1), content: { text: "first line\n\n```ts\nconst x = 1;\n```\n" + "w ".repeat(5_000) } },
      ],
    });

    const bot = await botOf(userId, botId);
    expect(bot.lastMessagePreview).not.toBeNull();
    expect(bot.lastMessagePreview!.length).toBeLessThanOrEqual(120);
    expect(bot.lastMessagePreview).not.toMatch(/[\n\t]/);
    expect(bot.lastMessagePreview!.startsWith("first line ```ts const x = 1; ``` w w")).toBe(true);
    expect(bot.lastMessagePreview!.endsWith("…")).toBe(true);
  });

  test("keeps Vietnamese text and treats markup as text", async () => {
    const userId = await makeActor();
    const botId = await createBot(userId, "Viet");
    await seedThread(userId, botId, {
      updatedAt: at(1),
      messages: [{ createdAt: at(1), content: { text: "Xin chào <img src=x onerror=alert(1)> bạn" } }],
    });

    expect((await botOf(userId, botId)).lastMessagePreview).toBe(
      "Xin chào <img src=x onerror=alert(1)> bạn",
    );
  });

  test("reads a content stored as a JSON string, and has no preview for content without text", async () => {
    const userId = await makeActor();
    const stringBot = await createBot(userId, "String content");
    const emptyBot = await createBot(userId, "No text content");
    await seedThread(userId, stringBot, {
      updatedAt: at(1),
      messages: [{ createdAt: at(1), content: "plain string content", role: "user" }],
    });
    await seedThread(userId, emptyBot, {
      updatedAt: at(1),
      messages: [{ createdAt: at(5), content: { parts: [] } }],
    });

    expect((await botOf(userId, stringBot)).lastMessagePreview).toBe("plain string content");
    const empty = await botOf(userId, emptyBot);
    expect(empty.lastMessagePreview).toBeNull();
    expect(empty.lastActivityAt).toBe(at(5).toISOString());
  });

  test("an archived bot is not listed", async () => {
    const userId = await makeActor();
    const botId = await createBot(userId, "Gone");
    await seedThread(userId, botId, {
      updatedAt: at(1),
      messages: [{ createdAt: at(1), content: { text: "still stored" } }],
    });
    const archive = await harness.app.request(`/api/bots/${botId}`, {
      method: "DELETE",
      headers: { ...asUser(userId) },
    });
    expect(archive.status).toBe(204);

    expect((await listBots(userId)).map((bot) => bot.id)).not.toContain(botId);
  });

  test("reflects a real chat: the preview is the bot's reply and the time is its message time", async () => {
    const userId = await makeActor();
    const threadId = crypto.randomUUID();
    const seedBot = (await listBots(userId)).find((bot) => bot.name === "Assistant")!;
    const run = await postRun(harness.app, {
      userId,
      botId: seedBot.id,
      body: runBody({
        threadId,
        messages: [{ id: crypto.randomUUID(), role: "user", content: "ping from the activity test" }],
      }),
    });
    expect(run.status).toBe(200);
    await run.text();

    const history = (await (await getMessages(harness.app, { userId, threadId })).json()) as {
      messages: Array<{ content: string; createdAt: string }>;
    };
    const last = history.messages.at(-1)!;
    const bot = await botOf(userId, seedBot.id);
    expect(last.content.length).toBeGreaterThan(0);
    expect(bot.lastMessagePreview).toBe(last.content.replace(/\s+/g, " ").trim().slice(0, 120));
    expect(bot.lastActivityAt).toBe(last.createdAt);
  });

  test("user B never sees user A's activity (two actors)", async () => {
    const userA = await makeActor();
    const userB = await makeActor();
    const botA = await createBot(userA, "A bot");
    await seedThread(userA, botA, {
      updatedAt: at(1),
      messages: [{ createdAt: at(1), content: { text: "A private message" } }],
    });
    const botB = await createBot(userB, "B bot");
    await seedThread(userB, botB, {
      updatedAt: at(2),
      messages: [{ createdAt: at(2), content: { text: "B own message" } }],
    });

    const seenByB = await listBots(userB);
    expect(seenByB.map((bot) => bot.id)).not.toContain(botA);
    expect(JSON.stringify(seenByB)).not.toContain("A private message");
    expect(seenByB.find((bot) => bot.id === botB)!.lastMessagePreview).toBe("B own message");
    // B's seed bot has no chat, however much A has written.
    expect(seenByB.find((bot) => bot.name === "Assistant")!.lastMessagePreview).toBeNull();

    const seenByA = await listBots(userA);
    expect(JSON.stringify(seenByA)).not.toContain("B own message");
    expect(seenByA.find((bot) => bot.id === botA)!.lastMessagePreview).toBe("A private message");
  });
});
