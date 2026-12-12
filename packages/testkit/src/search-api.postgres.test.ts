import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { Client } from "pg";
import { writeFile } from "node:fs/promises";
import { SearchResponseSchema } from "@ownbot/contracts";
import { testDatabaseUrl } from "./test-database.ts";
import { deleteUsersByIds, createThread, messages, messageSearchQuery } from "@ownbot/db";
import { SEARCH_QUERY_MAX_LENGTH } from "@ownbot/server";
import {
  type AgentHarness,
  createAgentHarness,
  postRun,
  runBody,
  seedActor,
  asUser,
} from "@ownbot/testkit";

const enabled = process.env.VERIFY_DATABASE === "1";

interface SearchResultJson {
  threadId: string;
  botId: string;
  threadTitle: string | null;
  messageId: string;
  role: string;
  createdAt: string;
  snippet: Array<{ text: string; highlight: boolean }>;
}

describe.skipIf(!enabled)("GET /api/search", () => {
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

  /** A titled thread on the bot with one user message, answered by the echo runtime. */
  async function chat(userId: string, botId: string, title: string, text: string) {
    const response = await api(userId, "POST", `/api/bots/${botId}/threads`, { title });
    const { thread } = (await response.json()) as { thread: { id: string } };
    const messageId = crypto.randomUUID();
    const run = await postRun(harness.app, {
      userId,
      botId,
      body: runBody({ threadId: thread.id, messages: [{ id: messageId, role: "user", content: text }] }),
    });
    expect(run.status).toBe(200);
    await run.text();
    return { threadId: thread.id, messageId };
  }

  function search(userId: string, q: string): Promise<Response> {
    return api(userId, "GET", `/api/search?q=${encodeURIComponent(q)}`);
  }

  async function results(userId: string, q: string): Promise<SearchResultJson[]> {
    const response = await search(userId, q);
    expect(response.status, q).toBe(200);
    return ((await response.json()) as { results: SearchResultJson[] }).results;
  }

  function tag(prefix: string): string {
    return `${prefix}${crypto.randomUUID().slice(0, 8)}`;
  }

  test("pages exact DB keys across ties, unicode, bots and users; rejects foreign scope", async () => {
    const alice = await makeActor();
    const bob = await makeActor();
    const bot1 = await createBot(alice, "Một");
    const bot2 = await createBot(alice, "Hai");
    const foreignBot = await createBot(bob, "Private");
    const query = `chào ${tag("pages")}`;
    const expected: Array<{ threadId: string; messageId: string; tick: number; botId: string }> = [];
    for (const [userId, botId] of [[alice, bot1], [alice, bot2], [bob, foreignBot]] as const) {
      for (let t = 0; t < 3; t++) {
        const thread = await createThread(harness.db, { userId, botId });
        for (let i = 0; i < 17; i++) {
          // Same IDs across threads and sub-millisecond timestamps in reverse ID order.
          const messageId = `shared-${String(i).padStart(2, "0")}`;
          const tick = Math.floor((16 - i) / 3);
          await harness.db.insert(messages).values({
            threadId: thread.id, id: messageId, role: "user",
            content: { text: `${query.normalize("NFD")} 😀 <b>text</b> \uE000fake\uE001` },
            createdAt: sql`'2026-11-01T00:00:00Z'::timestamptz + ${tick} * interval '1 microsecond'`,
          });
          if (userId === alice) expected.push({ threadId: thread.id, messageId, tick, botId });
        }
      }
    }
    expected.sort((a, b) => b.tick - a.tick || a.threadId.localeCompare(b.threadId) || a.messageId.localeCompare(b.messageId));
    async function page(userId: string, params: Record<string, string>) {
      const response = await api(userId, "GET", `/api/search?${new URLSearchParams({ q: query, ...params })}`);
      expect(response.status).toBe(200);
      return SearchResponseSchema.parse(await response.json());
    }
    const first = await page(alice, {});
    expect(first.results).toHaveLength(20);
    expect(first.nextCursor).not.toBeNull();
    const cursor = first.nextCursor!;
    const key = (hit: { threadId: string; messageId: string }) => `${hit.threadId}/${hit.messageId}`;
    const seen = first.results.map(key);
    let next: string | null = cursor;
    for (let n = 0; next !== null && n < 30; n++) {
      // NFC-equivalent queries share a scope, and page size may change.
      const current = await page(alice, { cursor: next, limit: "7", q: ` ${query.normalize("NFD")} ` });
      seen.push(...current.results.map(key));
      next = current.nextCursor;
    }
    expect(next).toBeNull();
    expect(seen).toEqual(expected.map(key));
    expect(new Set(seen).size).toBe(102);
    expect((await page(alice, { limit: "100" })).results).toHaveLength(100);
    const scoped = await page(alice, { botId: bot1, limit: "100" });
    expect(scoped.results.map(key)).toEqual(expected.filter((hit) => hit.botId === bot1).map(key));
    expect(scoped.nextCursor).toBeNull();
    expect((await page(alice, { botId: foreignBot })).results).toEqual([]);
    expect((await page(alice, { botId: crypto.randomUUID() })).results).toEqual([]);
    const botPage = await page(alice, { botId: bot1, limit: "7" });
    expect(botPage.nextCursor).toEqual(expect.any(String));
    const botRest = await page(alice, { botId: bot1.toUpperCase(), cursor: botPage.nextCursor!, limit: "100" });
    expect([...botPage.results, ...botRest.results].map(key)).toEqual(scoped.results.map(key));
    expect(botRest.nextCursor).toBeNull();
    for (const [userId, params] of [
      [bob, { cursor }], [alice, { cursor, botId: bot1 }],
      [alice, { cursor, q: `${query} other` }],
      [alice, { cursor: botPage.nextCursor! }],
      [alice, { cursor: botPage.nextCursor!, botId: bot2 }],
    ] as Array<[string, Record<string, string>]>) {
      const response = await api(userId, "GET", `/api/search?${new URLSearchParams({ q: query, ...params })}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_query" });
    }
    // Fabricating a position does not grant access to its thread or user's messages.
    const payload = JSON.parse(Buffer.from(cursor, "base64url").toString()) as Record<string, unknown>;
    for (const patch of [
      { v: 2 }, { createdAtKey: "2026-99-99T00:00:00.000000Z" },
      { createdAtKey: "0000-01-01T00:00:00.000000Z" },
      { threadId: "invalid" }, { messageId: "bad\u0000id" },
    ]) {
      const invalid = Buffer.from(JSON.stringify({ ...payload, ...patch })).toString("base64url");
      const response = await api(alice, "GET", `/api/search?${new URLSearchParams({ q: query, cursor: invalid })}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_query" });
    }
    payload.threadId = crypto.randomUUID();
    const forged = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const bounded = await page(alice, { cursor: forged, limit: "100" });
    expect(bounded.results.every((hit) => hit.botId === bot1 || hit.botId === bot2)).toBe(true);
    // Archiving/deleting the boundary does not invalidate its immutable position.
    const archivedThread = first.results.at(-1)!.threadId;
    expect((await api(alice, "DELETE", `/api/threads/${archivedThread}`)).status).toBe(204);
    const remaining = await page(alice, { cursor, limit: "100" });
    expect(remaining.results.map(key)).toEqual(expected.slice(20).filter((hit) => hit.threadId !== archivedThread).map(key));
  });

  test("rejects invalid pagination parameters through the HTTP mapper", async () => {
    const actor = await makeActor();
    for (const suffix of [
      "limit=0", "limit=101", "limit=-1", "limit=1.5", "limit=NaN", "limit=", "limit=1&limit=2",
      "cursor=", "cursor=%%%", "cursor=e30", "cursor=a&cursor=b", "botId=bad", "botId=a&botId=b", "unknown=1",
      `cursor=${"a".repeat(8193)}`,
    ]) {
      const response = await api(actor, "GET", `/api/search?q=word&${suffix}`);
      expect(response.status, suffix).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_query" });
    }
  });

  test("explains the real FTS page query on a representative dataset without forcing indexes", async () => {
    const actor = await makeActor();
    const botId = await createBot(actor, "Explain");
    const thread = await createThread(harness.db, { userId: actor, botId });
    const client = new Client({ connectionString: testDatabaseUrl() });
    await client.connect();
    try {
      // Keep the EXPLAIN data visible to these plans only. Rolling it back avoids cascading
      // through 20,000 messages when the shared test harness deletes its users.
      await client.query("begin");
      await client.query(`insert into messages (thread_id, id, role, content, created_at)
        select $1::uuid, 'explain-' || n, 'user',
          jsonb_build_object('text', case when n % 100 = 0 then 'selectiveword chào' else 'ordinary text' end),
          '2026-01-01'::timestamptz + n * interval '1 microsecond'
        from generate_series(1, 20000) n`, [thread.id]);
      await client.query("analyze messages");
      await client.query("analyze threads");
      const plans: string[] = [];
      for (const query of ["selectiveword", "ordinary"]) {
        for (const after of [undefined, { createdAtKey: "2026-01-01T00:00:00.010000Z", threadId: thread.id, messageId: "explain-10000" }]) {
          const statement = messageSearchQuery(harness.db, { userId: actor, query, limit: 21, ...(after ? { after } : {}) }).toSQL();
          const result = await client.query(`explain (analyze, buffers, format text) ${statement.sql}`, statement.params);
          const plan = result.rows.map((row: { "QUERY PLAN": string }) => row["QUERY PLAN"]).join("\n");
          expect(plan).toContain("Execution Time:");
          expect(plan).toContain("Limit");
          plans.push(`${query} / ${after ? "continuation" : "first"}\n${plan}`);
        }
      }
      await writeFile(new URL("../ss04-explain.log", import.meta.url), plans.join("\n\n"));
    } finally {
      try {
        await client.query("rollback");
      } finally {
        await client.end();
      }
    }
  });

  test("empty results preserve the exact JSON response", async () => {
    const response = await search(await makeActor(), "unmatched");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.text()).toBe(JSON.stringify({ results: [], nextCursor: null }));
  });

  test("Vietnamese, English and mixed queries find the user's and the bot's messages", async () => {
    const userId = await makeActor();
    const botId = await createBot(userId, "Trợ lý");
    const word = tag("t");
    const vi = await chat(userId, botId, "Thời tiết", `Thời tiết Hà Nội hôm nay thế nào? ${word}`);
    const en = await chat(userId, botId, "Deploy", `How do I deploy the server? ${word}`);

    const vietnamese = await results(userId, `hà nội ${word}`);
    expect(vietnamese.map((hit) => [hit.threadId, hit.role])).toEqual([
      [vi.threadId, "assistant"],
      [vi.threadId, "user"],
    ]);
    expect(vietnamese[1]).toMatchObject({
      botId,
      threadTitle: "Thời tiết",
      messageId: vi.messageId,
      createdAt: expect.any(String),
    });
    expect(vietnamese[1]!.snippet.filter((s) => s.highlight).map((s) => s.text)).toEqual([
      "Hà",
      "Nội",
      word,
    ]);

    const english = await results(userId, `DEPLOY ${word}`);
    expect(english.map((hit) => hit.threadId)).toEqual([en.threadId, en.threadId]);

    // Mixed: one English and one Vietnamese word, newest thread first.
    const mixed = await results(userId, `${word} or thời`);
    expect(mixed.map((hit) => hit.threadId)).toEqual([
      en.threadId,
      en.threadId,
      vi.threadId,
      vi.threadId,
    ]);
    expect(await results(userId, `server thời ${word}`)).toEqual([]);
  });

  test("another user's messages are never returned", async () => {
    const alice = await makeActor();
    const bob = await makeActor();
    const word = tag("secret");
    await chat(alice, await createBot(alice, "A"), "private", `bí mật ${word}`);

    expect(await results(bob, word)).toEqual([]);
    expect(await results(bob, `bí mật ${word}`)).toEqual([]);
    expect(await results(alice, word)).toHaveLength(2);
  });

  test("archived threads are excluded", async () => {
    const userId = await makeActor();
    const botId = await createBot(userId, "X");
    const word = tag("arch");
    const kept = await chat(userId, botId, "kept", `lưu trữ ${word}`);
    const dropped = await chat(userId, botId, "dropped", `lưu trữ ${word}`);
    expect((await api(userId, "DELETE", `/api/threads/${dropped.threadId}`)).status).toBe(204);

    const hits = await results(userId, word);
    expect(new Set(hits.map((hit) => hit.threadId))).toEqual(new Set([kept.threadId]));
  });

  test("highlights are structured segments: no markers, and message markup stays plain data", async () => {
    const userId = await makeActor();
    const word = tag("xss");
    await chat(userId, await createBot(userId, "X"), "x", `<img src=x onerror=alert(1)> ${word}`);

    const response = await search(userId, word);
    const raw = await response.text();
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    expect(raw).not.toMatch(/[\uE000\uE001]/);
    // The server adds no markup of its own; markup typed into a message is just text in a
    // non-highlighted segment, for the client to render as text.
    const hits = (JSON.parse(raw) as { results: SearchResultJson[] }).results;
    expect(hits).toHaveLength(2);
    for (const hit of hits) {
      expect(hit.snippet.at(-1)).toEqual({ text: word, highlight: true });
      expect(hit.snippet.filter((s) => s.highlight).map((s) => s.text)).toEqual([word]);
      expect(hit.snippet.slice(0, -1).map((s) => s.text).join("")).toContain("onerror=alert(1)>");
    }
  });

  test("q must be 1–200 characters after trimming, given once, without NUL", async () => {
    const userId = await makeActor();
    const bad = [
      "/api/search",
      "/api/search?q=",
      `/api/search?q=${encodeURIComponent("   ")}`,
      `/api/search?q=${"x".repeat(SEARCH_QUERY_MAX_LENGTH + 1)}`,
      "/api/search?q=a&q=b",
      "/api/search?q=a%00b",
    ];
    for (const path of bad) {
      const response = await api(userId, "GET", path);
      expect(response.status, path).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_query" });
    }
    expect((await search(userId, "x".repeat(SEARCH_QUERY_MAX_LENGTH))).status).toBe(200);
    expect((await search(userId, ` ${"x".repeat(SEARCH_QUERY_MAX_LENGTH)} `)).status).toBe(200);
  });

  test("hostile queries answer 200, never 500", async () => {
    const userId = await makeActor();
    const word = tag("h");
    await chat(userId, await createBot(userId, "X"), "x", `quote's "test" ${word}`);
    const hostile = [
      "'",
      '"',
      "\\",
      "' or 1=1 --",
      "a & b | !c <-> d:*",
      "((",
      "!!!",
      "%_",
      "😀",
      `"${word}`,
      `${word}'`,
    ];
    for (const q of hostile) {
      expect((await search(userId, q)).status, q).toBe(200);
    }
    expect(await results(userId, `quote's ${word}`)).toHaveLength(2);
  });
});
