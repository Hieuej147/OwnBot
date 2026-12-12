import { sql } from "drizzle-orm";
import { createDb, currentDatabaseName } from "@ownbot/db";
import { TEST_DATABASE_NAME, testDatabaseUrl } from "../test-database.ts";

const handle = createDb(testDatabaseUrl());
try {
  if (await currentDatabaseName(handle.db) !== TEST_DATABASE_NAME) throw new Error("Refusing scratch inspection outside the test database");
  const [row] = await handle.db.execute<{ count: number }>(sql`select count(*)::int as count from pg_database where starts_with(datname, 'ownbot_migration_')`);
  if (row!.count !== 0) throw new Error(`${row!.count} migration scratch databases remain`);
  process.stdout.write("Migration scratch databases remaining: 0\n");
} finally { await handle.close(); }
