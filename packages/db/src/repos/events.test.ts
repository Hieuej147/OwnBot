import { drizzle } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";
import { expect, test, vi } from "vitest";
import * as schema from "../schema.ts";
import { runStartSeq } from "./events.ts";

test("the run cursor correlates both event subqueries with the owned thread", async () => {
  const unsafe = vi.fn((_query: string, _params: unknown[]) => ({ values: async () => [[8]] }));
  const client = { options: { parsers: {}, serializers: {} }, unsafe } as unknown as Sql;
  const db = drizzle(client, { schema });
  const threadId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const runId = crypto.randomUUID();

  expect(await runStartSeq(db, { threadId, userId, runId })).toBe(8);

  const [query, params] = unsafe.mock.calls[0]!;
  expect(query.match(/"events"\."thread_id" = "threads"\."id"/g)).toHaveLength(2);
  expect(query).toContain('"threads"."user_id"');
  expect(params).toEqual(expect.arrayContaining([runId, threadId, userId]));
});
