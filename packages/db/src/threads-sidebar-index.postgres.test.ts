import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "./migration-test-db.ts";
import { createBot, listBotActivity } from "./repos/bots.ts";
import { listThreadsForUser } from "./repos/threads.ts";
import * as schema from "./schema.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("sidebar thread index", () => {
  let scratch: ScratchDatabase;
  const userId = crypto.randomUUID();

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
    await scratch.handle.db.insert(schema.users).values({ id: userId, email: "sidebar-index@example.com" });
    const bot = await createBot(scratch.handle.db, { userId, name: "Sidebar index" });
    await scratch.handle.db.execute(sql`
      insert into threads (user_id, bot_id, updated_at)
      select ${userId}::uuid, ${bot.id}::uuid,
        timestamptz '2026-01-01' + n * interval '1 second'
      from generate_series(1, 5000) as n
    `);
    await scratch.handle.db.execute(sql`
      update threads set reply_seq = 1 where user_id = ${userId} and updated_at < timestamptz '2026-01-01 00:00:11+00'
    `);
    await scratch.handle.db.execute(sql`
      update threads set archived_at = now() where user_id = ${userId} and updated_at > timestamptz '2026-01-01 01:10:00+00'
    `);
    await scratch.handle.db.execute(sql`analyze threads`);
    await scratch.handle.db.execute(sql`analyze bots`);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("first and cursor pages use the migrated index without sorting threads", async () => {
    const client = postgres(scratch.url, { max: 1, onnotice: () => {} });
    const queries: { query: string; params: unknown[] }[] = [];
    const db = drizzle(client, {
      schema,
      logger: { logQuery(query, params) { queries.push({ query, params }); } },
    });
    try {
      const first = await listThreadsForUser(db, { userId, limit: 30 });
      expect(first.threads).toHaveLength(30);
      expect(first.nextCursor).not.toBeNull();
      const second = await listThreadsForUser(db, { userId, limit: 30, cursor: first.nextCursor! });
      expect(second.threads).toHaveLength(30);
      expect(new Set([...first.threads, ...second.threads].map((thread) => thread.id)).size).toBe(60);
      const lists = queries.filter(({ query }) => query.includes('from "threads"'));
      expect(lists).toHaveLength(2);

      // Explain the repository's actual SQL, including its bot join and owner-scoped cursor.
      for (const [page, captured] of lists.entries()) {
        const params = captured.params.map((value) => {
          if (typeof value !== "string" && typeof value !== "number") {
            throw new Error("Unexpected sidebar query parameter");
          }
          return value;
        });
        const plan = await client.unsafe(`EXPLAIN (FORMAT JSON) ${captured.query}`, params);
        const nodes: Record<string, unknown>[] = [];
        const visit = (node: Record<string, unknown>) => {
          nodes.push(node);
          for (const child of (node.Plans ?? []) as Record<string, unknown>[]) visit(child);
        };
        visit(plan[0]!["QUERY PLAN"][0].Plan);
        const scan = nodes.find((node) => node["Index Name"] === "threads_user_id_updated_at_idx");
        expect(scan, `page ${page + 1}: ${JSON.stringify(plan)}`).toBeDefined();
        expect(nodes.some((node) => String(node["Node Type"]).includes("Sort"))).toBe(false);
        expect(scan!["Index Cond"]).toContain("user_id");
        if (page === 1) expect(scan!["Index Cond"]).toContain("ROW(updated_at, id)");
      }
      const delta = await listThreadsForUser(db, { userId, limit: 30, changedSince: "2026-01-01T01:22:00Z" });
      expect(delta.threads).toHaveLength(30);
      const deltaQuery = queries.at(-1)!;
      const deltaPlan = await client.unsafe(`EXPLAIN (FORMAT JSON) ${deltaQuery.query}`, deltaQuery.params as Array<number | string>);
      const deltaPlanText = JSON.stringify(deltaPlan);
      expect(deltaPlanText).toContain("threads_user_id_sync_idx");
      expect(deltaPlanText).toContain("updated_at >");
      expect(await listBotActivity(db, { userId })).toEqual([expect.objectContaining({ unreadChats: 10 })]);
      const count = queries.at(-1)!;
      const plan = await client.unsafe(`EXPLAIN (FORMAT JSON) ${count.query}`, count.params as Array<number | string>);
      expect(JSON.stringify(plan)).toContain("threads_user_bot_unread_idx");
    } finally {
      await client.end({ timeout: 5 });
    }
  });
});
