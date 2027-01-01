import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "./migration-test-db.ts";
import { createBot } from "./repos/bots.ts";
import { listContextCompactionMarkers, listMemoryChangeThreadEvents, listRoutineThreadEvents } from "./repos/events.ts";
import { listTaskReports } from "./repos/task-reports.ts";
import * as schema from "./schema.ts";

type PlanNode = Record<string, unknown>;

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("thread custom event index", () => {
  let scratch: ScratchDatabase;
  const userId = crypto.randomUUID();
  let threadId: string;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
    const { db } = scratch.handle;
    await db.insert(schema.users).values({ id: userId, email: "custom-events-index@example.com" });
    const bot = await createBot(db, { userId, name: "Custom events index" });
    const [thread] = await db.insert(schema.threads).values({ userId, botId: bot.id }).returning();
    threadId = thread!.id;
    // A long chat: 1500 runs of 60 events each, a context usage custom event in every run and a
    // compaction marker in every 300th, plus thread-level reads and the odd routine or memory change.
    await db.execute(sql`
      insert into events (thread_id, run_id, seq, type, payload)
      select ${threadId}::uuid, r.run_id, r.n * 61 + e.i,
        case when e.i = 0 then 'RUN_STARTED' when e.i in (1, 2) then 'CUSTOM' else 'TEXT_MESSAGE_CONTENT' end,
        case
          when e.i = 1 then '{"type":"CUSTOM","name":"ownbot.context_usage"}'::jsonb
          when e.i = 2 and r.n % 300 = 0 then '{"type":"CUSTOM","name":"ownbot.context_compacted","value":{}}'::jsonb
          when e.i = 2 then '{"type":"CUSTOM","name":"ownbot.message_attachments"}'::jsonb
          else '{"type":"TEXT_MESSAGE_CONTENT","delta":"hello"}'::jsonb
        end
      from (select n, gen_random_uuid() as run_id from generate_series(1, 1500) n) r, generate_series(0, 59) e(i)
    `);
    await db.execute(sql`
      insert into events (thread_id, seq, type, payload)
      select ${threadId}::uuid, n * 61 + 60,
        case when n % 500 = 0 then 'CUSTOM' else 'ownbot.thread_reply' end,
        case when n % 1000 = 0 then '{"type":"CUSTOM","name":"memory.changed","value":{}}'::jsonb
          when n % 500 = 0 then '{"type":"CUSTOM","name":"routine.updated","value":{}}'::jsonb
          else '{"kind":"message","id":"m"}'::jsonb end
      from generate_series(1, 1500) n
    `);
    await db.execute(sql`analyze events`);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("opening a chat reads its compaction markers and thread-level events without scanning the whole log", async () => {
    const client = postgres(scratch.url, { max: 1, onnotice: () => {} });
    const queries: { query: string; params: unknown[] }[] = [];
    const db = drizzle(client, { schema, logger: { logQuery(query, params) { queries.push({ query, params }); } } });
    try {
      expect(await listContextCompactionMarkers(db, { userId, threadId })).toHaveLength(5);
      expect(await listRoutineThreadEvents(db, userId, threadId)).toHaveLength(2);
      expect(await listMemoryChangeThreadEvents(db, userId, threadId)).toHaveLength(1);
      expect(await listTaskReports(db, { userId, threadId })).toEqual([]);
      expect(queries).toHaveLength(4);
      for (const captured of queries) {
        const plan = await client.unsafe(`EXPLAIN (FORMAT JSON) ${captured.query}`, captured.params as (string | number)[]);
        const nodes: PlanNode[] = [];
        const visit = (node: PlanNode) => {
          nodes.push(node);
          for (const child of (node.Plans ?? []) as PlanNode[]) visit(child);
        };
        visit(plan[0]!["QUERY PLAN"][0].Plan);
        const eventNodes = nodes.filter((node) => node["Relation Name"] === "events" || String(node["Index Name"] ?? "").startsWith("events_"));
        expect(eventNodes.length, JSON.stringify(plan)).toBeGreaterThan(0);
        // The scan must be bounded by the event name (or the thread-level rows), never the thread alone.
        expect(eventNodes.some((node) => node["Node Type"] === "Seq Scan"), JSON.stringify(plan)).toBe(false);
        expect(eventNodes.some((node) => /payload ->> 'name'|run_id IS NULL/.test(String(node["Index Cond"] ?? ""))), JSON.stringify(plan)).toBe(true);
      }
      const [compaction] = queries;
      const plan = await client.unsafe(`EXPLAIN (FORMAT JSON) ${compaction!.query}`, compaction!.params as (string | number)[]);
      expect(JSON.stringify(plan)).toContain("events_thread_custom_name_idx");
    } finally {
      await client.end();
    }
  });
});
