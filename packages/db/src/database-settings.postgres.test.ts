import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { createDb } from "./client.ts";
import { createScratchDatabase } from "./migration-test-db.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("LISTEN uses its own DSN and session even while the DML pool is occupied", async () => {
  const scratch = await createScratchDatabase();
  const realtime = new URL(scratch.url);
  realtime.searchParams.set("application_name", "ownbot_realtime_test");
  const handle = createDb(scratch.url, { DB_POOL_MAX: "1", REALTIME_DATABASE_URL: realtime.href });
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  const dml = handle.db.transaction(async () => {
    enter();
    await released;
  });
  try {
    await entered;
    let receive!: (value: string) => void;
    const received = new Promise<string>((resolve) => { receive = resolve; });
    const subscription = await handle.listen("ownbot_events", receive);
    try {
      const rows = await scratch.handle.db.execute<{ app: string }>(sql`
        select application_name as app from pg_stat_activity
        where datname = current_database() and application_name = 'ownbot_realtime_test'`);
      expect(rows).toHaveLength(1);
      await scratch.handle.db.execute(sql`select pg_notify('ownbot_events', 'committed')`);
      expect(await received).toBe("committed");
    } finally {
      await subscription.unlisten();
    }
  } finally {
    release();
    try { await dml; } finally {
      await handle.close();
      await scratch.drop();
    }
  }
});
