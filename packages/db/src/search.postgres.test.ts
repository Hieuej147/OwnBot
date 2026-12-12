import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { createDb, type DatabaseHandle } from "./client.ts";
import { archiveBot, createBot } from "./repos/bots.ts";
import { archiveThread, createThread } from "./repos/threads.ts";
import {
  SEARCH_RESULT_LIMIT,
  type MessageSearchHit,
  messageMatches,
  searchMessages,
} from "./repos/search.ts";
import { deleteUsersByIds } from "./repos/users.ts";
import { messages, users } from "./schema.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
const runTag = `${process.pid}-${Date.now()}`;

function snippetText(hit: MessageSearchHit): string {
  return hit.snippet.map((segment) => segment.text).join("");
}

function highlighted(hit: MessageSearchHit): string[] {
  return hit.snippet.filter((segment) => segment.highlight).map((segment) => segment.text);
}

describe.skipIf(!enabled)("message full-text search", () => {
  let handle: DatabaseHandle;
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  let botA: string;
  let botA2: string;
  let botB: string;
  let clock = Date.parse("2026-03-01T00:00:00Z");

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values([
      { id: userA, email: `search-a-${runTag}@example.com` },
      { id: userB, email: `search-b-${runTag}@example.com` },
    ]);
    botA = (await createBot(handle.db, { userId: userA, name: "A" })).id;
    botA2 = (await createBot(handle.db, { userId: userA, name: "A2" })).id;
    botB = (await createBot(handle.db, { userId: userB, name: "B" })).id;
  });

  afterAll(async () => {
    if (!handle) return;
    await deleteUsersByIds(handle.db, [userA, userB]);
    await handle.close();
  });

  /** A thread holding `texts` as messages, each one minute newer than anything before. */
  async function seedThread(
    userId: string,
    botId: string,
    texts: Array<string | { content: unknown; role?: string }>,
    title = "t",
  ): Promise<{ threadId: string; messageIds: string[] }> {
    const thread = await createThread(handle.db, { userId, botId, title });
    const messageIds: string[] = [];
    for (const entry of texts) {
      const id = crypto.randomUUID();
      const { content, role } =
        typeof entry === "string" ? { content: { text: entry }, role: "user" } : entry;
      clock += 60_000;
      await handle.db.insert(messages).values({
        id,
        threadId: thread.id,
        role: role ?? "assistant",
        content,
        createdAt: new Date(clock),
      });
      messageIds.push(id);
    }
    return { threadId: thread.id, messageIds };
  }

  /** Each test searches for a word unique to it, so tests do not see each other's rows. */
  function word(prefix: string): string {
    return `${prefix}${crypto.randomUUID().slice(0, 8)}`;
  }

  test("Vietnamese: diacritics and case-insensitivity, but no accent folding", async () => {
    const tag = word("vn");
    const { messageIds } = await seedThread(userA, botA, [`Xin CHÀO các bạn ${tag}`]);

    const lower = await searchMessages(handle.db, { userId: userA, query: `chào ${tag}` });
    expect(lower.map((hit) => hit.messageId)).toEqual(messageIds);
    expect(highlighted(lower[0]!)).toEqual(["CHÀO", tag]);

    const upper = await searchMessages(handle.db, { userId: userA, query: `CHÀO ${tag}` });
    expect(upper.map((hit) => hit.messageId)).toEqual(messageIds);

    // 'simple' keeps diacritics: "chao" is a different word from "chào".
    expect(await searchMessages(handle.db, { userId: userA, query: `chao ${tag}` })).toEqual([]);
  });

  test("Vietnamese: decomposed (NFD) text and queries match their precomposed (NFC) form", async () => {
    const tag = word("nfd");
    const nfd = "Đường phố Hà Nội".normalize("NFD");
    const { messageIds } = await seedThread(userA, botA, [`${nfd} ${tag}`]);

    for (const query of [`hà nội ${tag}`, `${"hà nội".normalize("NFD")} ${tag}`]) {
      const hits = await searchMessages(handle.db, { userId: userA, query });
      expect(hits.map((hit) => hit.messageId), query).toEqual(messageIds);
    }
  });

  test("Vietnamese: words are ANDed in any order, quotes make a phrase", async () => {
    const tag = word("phrase");
    const { messageIds } = await seedThread(userA, botA, [
      `hôm nay trời đẹp ${tag}`,
      `trời hôm nay đẹp ${tag}`,
    ]);

    const anyOrder = await searchMessages(handle.db, { userId: userA, query: `hôm nay ${tag}` });
    expect(anyOrder.map((hit) => hit.messageId).sort()).toEqual([...messageIds].sort());

    const phrase = await searchMessages(handle.db, {
      userId: userA,
      query: `"trời đẹp" ${tag}`,
    });
    expect(phrase.map((hit) => hit.messageId)).toEqual([messageIds[0]]);
  });

  test("English: case-insensitive whole words, no stemming", async () => {
    const tag = word("en");
    const { messageIds } = await seedThread(userA, botA, [`Please DEPLOY the server ${tag}`]);

    const hits = await searchMessages(handle.db, { userId: userA, query: `deploy ${tag}` });
    expect(hits.map((hit) => hit.messageId)).toEqual(messageIds);
    // No English stemmer under 'simple': "deploying" is another word.
    expect(await searchMessages(handle.db, { userId: userA, query: `deploying ${tag}` })).toEqual(
      [],
    );
  });

  test("mixed Vietnamese and English in one query", async () => {
    const tag = word("mix");
    const { messageIds } = await seedThread(userA, botA, [
      `Gọi API bị lỗi 500 khi deploy ${tag}`,
      `API vẫn chạy ${tag}`,
    ]);

    const hits = await searchMessages(handle.db, { userId: userA, query: `api lỗi ${tag}` });
    expect(hits.map((hit) => hit.messageId)).toEqual([messageIds[0]]);
    expect(highlighted(hits[0]!)).toEqual(["API", "lỗi", tag]);
  });

  test("searches every bot of the user and never another user's messages", async () => {
    const tag = word("iso");
    const onA = await seedThread(userA, botA, [`alpha ${tag}`], "on A");
    const onA2 = await seedThread(userA, botA2, [`alpha ${tag}`], "on A2");
    const ofB = await seedThread(userB, botB, [`alpha ${tag}`, `alpha ${tag} again`]);

    const forA = await searchMessages(handle.db, { userId: userA, query: tag });
    expect(forA.map((hit) => [hit.threadId, hit.botId, hit.threadTitle])).toEqual([
      [onA2.threadId, botA2, "on A2"],
      [onA.threadId, botA, "on A"],
    ]);

    const forB = await searchMessages(handle.db, { userId: userB, query: tag });
    expect(forB.map((hit) => hit.messageId)).toEqual([...ofB.messageIds].reverse());
  });

  test("archived threads are excluded; threads of an archived bot are not archived", async () => {
    const tag = word("arch");
    const archivedBot = (await createBot(handle.db, { userId: userA, name: "old bot" })).id;
    const live = await seedThread(userA, botA, [`beta ${tag}`]);
    const archived = await seedThread(userA, botA, [`beta ${tag}`]);
    const onArchivedBot = await seedThread(userA, archivedBot, [`beta ${tag}`]);
    await archiveThread(handle.db, { threadId: archived.threadId, userId: userA });
    await archiveBot(handle.db, { botId: archivedBot, userId: userA });

    const hits = await searchMessages(handle.db, { userId: userA, query: tag });
    expect(hits.map((hit) => hit.threadId)).toEqual([onArchivedBot.threadId, live.threadId]);
  });

  test(`newest first, at most ${SEARCH_RESULT_LIMIT} results, with role and time`, async () => {
    const tag = word("lim");
    const texts = Array.from({ length: SEARCH_RESULT_LIMIT + 3 }, (_, index) => ({
      content: { text: `gamma ${index} ${tag}` },
      role: index % 2 === 0 ? "user" : "assistant",
    }));
    const { messageIds } = await seedThread(userA, botA, texts);

    const hits = await searchMessages(handle.db, { userId: userA, query: tag });
    expect(hits.map((hit) => hit.messageId)).toEqual(
      [...messageIds].reverse().slice(0, SEARCH_RESULT_LIMIT),
    );
    expect(hits[0]).toMatchObject({ role: "user", createdAt: expect.any(Date) });
    expect(hits[1]?.role).toBe("assistant");
  });

  test("legacy content stored as a JSON string is searchable; other shapes are not", async () => {
    const tag = word("legacy");
    const { messageIds } = await seedThread(userA, botA, [
      { content: `plain string ${tag}` },
      { content: [{ type: "text", text: `array part ${tag}` }] },
      { content: { text: 42, note: tag } },
    ]);

    const hits = await searchMessages(handle.db, { userId: userA, query: tag });
    expect(hits.map((hit) => hit.messageId)).toEqual([messageIds[0]]);
  });

  test("the snippet is plain text segments without markup or stray markers", async () => {
    const tag = word("snip");
    await seedThread(userA, botA, [
      `<b>bold</b> <script>alert(1)</script> \uE000fake\uE001 ${tag} **markdown**`,
    ]);

    const [hit] = await searchMessages(handle.db, { userId: userA, query: tag });
    expect(highlighted(hit!)).toEqual([tag]);
    const text = snippetText(hit!);
    // The default text-search parser reads "<b>" and "<script>" as HTML tag tokens, which
    // ts_headline leaves out; the words between them stay, as text.
    expect(text).not.toContain("<");
    expect(text).toContain("alert(1)");
    expect(text).toContain("markdown");
    expect(text).not.toContain("**");
    // Markers inside the message are removed before ts_headline, so they cannot fake a match.
    expect(text).toContain("fake");
    expect(text).not.toMatch(/[\uE000\uE001]/);
  });

  test("a long message yields a short snippet around the match", async () => {
    const tag = word("long");
    const filler = Array.from({ length: 400 }, (_, index) => `từ${index}`).join(" ");
    await seedThread(userA, botA, [`${filler} ${tag} ${filler}`]);

    const [hit] = await searchMessages(handle.db, { userId: userA, query: tag });
    expect(highlighted(hit!)).toEqual([tag]);
    expect(snippetText(hit!).split(/\s+/).length).toBeLessThanOrEqual(30);
  });

  test("hostile queries never raise and operator characters do not act as operators", async () => {
    const tag = word("hostile");
    const { messageIds } = await seedThread(userA, botA, [`delta epsilon ${tag}`]);
    const hostile = [
      "'",
      '"',
      '"unclosed',
      "''",
      "\\",
      "&",
      "|",
      "!",
      "!!!",
      "<->",
      "<2>",
      ":*",
      "(((",
      ")",
      "' or 1=1 --",
      "'; drop table messages; --",
      "a & b | !c",
      "delta:*",
      "del:*",
      "-",
      "or",
      "😀",
      "\u200b",
      "%",
      "_",
    ];

    for (const query of hostile) {
      const hits = await searchMessages(handle.db, { userId: userA, query: `${query} ${tag}` });
      expect(Array.isArray(hits), query).toBe(true);
    }
    // ":*" is not a prefix operator here: "del" is not a word of the message.
    expect(await searchMessages(handle.db, { userId: userA, query: `del:* ${tag}` })).toEqual([]);
    const exact = await searchMessages(handle.db, { userId: userA, query: `delta:* ${tag}` });
    expect(exact.map((hit) => hit.messageId)).toEqual(messageIds);
    // "-word" excludes; a query with no words matches nothing.
    expect(
      await searchMessages(handle.db, { userId: userA, query: `delta -epsilon ${tag}` }),
    ).toEqual([]);
    expect(await searchMessages(handle.db, { userId: userA, query: "!!! ''" })).toEqual([]);
  });

  test("the match predicate is served by the GIN index messages_search_idx", async () => {
    // On a small table the planner may rightly start from the user's threads instead; here only
    // the predicate is planned, so a mismatch between it and the index expression shows up.
    const plan = await handle.db.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      return tx.execute<{ "QUERY PLAN": string }>(
        sql`explain select ${messages.id} from ${messages} where ${messageMatches("chào")}`,
      );
    });

    expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
      "Bitmap Index Scan on messages_search_idx",
    );
  });
});
