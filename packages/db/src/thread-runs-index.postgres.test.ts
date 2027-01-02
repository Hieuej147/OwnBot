import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "./migration-test-db.ts";
import { createBot, listThreadRunActivity } from "./repos/bots.ts";
import { loadEventTailSnapshot } from "./repos/event-tail-snapshot.ts";
import { getLatestRunForThread } from "./repos/runs.ts";
import * as schema from "./schema.ts";

type PlanNode = Record<string, unknown>;

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("thread run indexes", () => {
  let scratch: ScratchDatabase;
  const userId = crypto.randomUUID();
  let threadId: string;
  let latestRunId: string;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
    const { db } = scratch.handle;
    await db.insert(schema.users).values({ id: userId, email: "thread-runs-index@example.com" });
    const bot = await createBot(db, { userId, name: "Thread runs index" });
    const threadRows = await db.insert(schema.threads)
      .values(Array.from({ length: 20 }, () => ({ userId, botId: bot.id }))).returning({ id: schema.threads.id });
    threadId = threadRows[0]!.id;
    // A long chat of 3000 finished runs among other chats, then one that is running.
    await db.execute(sql`
      insert into runs (id, thread_id, status, created_at, finished_at)
      select gen_random_uuid(), t.id, 'completed', timestamptz '2026-01-01' + n * interval '1 minute', timestamptz '2026-01-01' + n * interval '1 minute'
      from threads t, generate_series(1, 3000) n where t.user_id = ${userId}
    `);
    latestRunId = crypto.randomUUID();
    await db.execute(sql`insert into runs (id, thread_id, status, created_at) values (${latestRunId}, ${threadId}, 'running', timestamptz '2026-12-01')`);
    await db.execute(sql`insert into events (thread_id, run_id, seq, type, payload)
      select thread_id, id, row_number() over (order by created_at, id), 'TEXT_MESSAGE_CONTENT', '{"delta":"old turn"}'::jsonb
      from runs where thread_id = ${threadId} and status = 'completed'`);
    await db.execute(sql`analyze runs`);
    await db.execute(sql`analyze events`);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("opening a chat finds its open run and its latest run without reading every run of the chat", async () => {
    const client = postgres(scratch.url, { max: 1, onnotice: () => {} });
    const queries: { query: string; params: unknown[] }[] = [];
    const db = drizzle(client, { schema, logger: { logQuery(query, params) { queries.push({ query, params }); } } });
    try {
      expect((await getLatestRunForThread(db, { threadId }))?.id).toBe(latestRunId);
      expect((await loadEventTailSnapshot(db, { userId, threadId, after: 0, pageReplay: true })).active?.id).toBe(latestRunId);
      const runQueries = queries.filter(({ query }) => /from "runs"/.test(query));
      expect(runQueries).toHaveLength(2);
      for (const captured of runQueries) {
        const plan = await client.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${captured.query}`, captured.params as (string | number)[]);
        const nodes: PlanNode[] = [];
        const visit = (node: PlanNode) => {
          nodes.push(node);
          for (const child of (node.Plans ?? []) as PlanNode[]) visit(child);
        };
        visit(plan[0]!["QUERY PLAN"][0].Plan);
        const read = nodes.filter((node) => node["Relation Name"] === "runs")
          .reduce((total, node) => total + Number(node["Actual Rows"] ?? 0) + Number(node["Rows Removed by Filter"] ?? 0), 0);
        expect(read, JSON.stringify(plan)).toBeLessThan(10);
      }
    } finally {
      await client.end();
    }
  });

  test("bot activity probes only open and recent runs, including old runs that just finished", async () => {
    const client = postgres(scratch.url, { max: 1, onnotice: () => {} });
    const queries: { query: string; params: unknown[] }[] = [];
    const db = drizzle(client, { schema, logger: { logQuery(query, params) { queries.push({ query, params }); } } });
    try {
      const [otherThread] = await db.select({ id: schema.threads.id }).from(schema.threads)
        .where(sql`${schema.threads.userId} = ${userId} and ${schema.threads.id} <> ${threadId}`).limit(1);
      const finishedThread = otherThread!.id;
      const [finished] = await db.execute<{ id: string }>(sql`insert into runs (thread_id, status, created_at, finished_at)
        values (${finishedThread}, 'failed', now() - interval '1 day', now()) returning id`);
      await db.execute(sql`insert into runs (thread_id, status, created_at, finished_at)
        values (${threadId}, 'completed', now(), now())`);
      queries.length = 0;
      const activity = await listThreadRunActivity(db, { userId });
      expect(activity).toHaveLength(2);
      expect(activity.find((row) => row.threadId === threadId)).toMatchObject({ runId: latestRunId, active: true, hasParts: false });
      expect(activity.find((row) => row.threadId === finishedThread)).toMatchObject({ runId: finished!.id, failure: "failed", failedAt: expect.any(Date) });
      const [captured] = queries;
      const plan = await client.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${captured!.query}`, captured!.params as (string | number)[]);
      const nodes: PlanNode[] = [];
      const visit = (node: PlanNode) => {
        nodes.push(node);
        for (const child of (node.Plans ?? []) as PlanNode[]) visit(child);
      };
      visit(plan[0]!["QUERY PLAN"][0].Plan);
      const read = nodes.filter((node) => node["Relation Name"] === "runs")
        .reduce((total, node) => total + Number(node["Actual Loops"] ?? 0) *
          (Number(node["Actual Rows"] ?? 0) + Number(node["Rows Removed by Filter"] ?? 0)), 0);
      expect(read, JSON.stringify(plan)).toBeLessThan(100);
      expect(JSON.stringify(plan)).toContain("runs_thread_id_finished_at_idx");
    } finally {
      await client.end();
    }
  });
});
