import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDb } from "@ownbot/db";
import { TEST_DATABASE_NAME, databaseNameOf, testDatabaseUrl } from "./test-database.ts";

const migrationsFolder = fileURLToPath(new URL("../../db/drizzle", import.meta.url));

/**
 * Vitest global setup: with VERIFY_DATABASE=1, drop and recreate the test database and apply
 * every migration, so each run starts from an empty, fully migrated database and never needs the
 * app database. The server's maintenance database (`postgres`) is only used for CREATE/DROP.
 */
export async function setup(): Promise<void> {
  if (process.env.VERIFY_DATABASE !== "1") return;

  const url = testDatabaseUrl();
  const maintenanceUrl = new URL(url);
  maintenanceUrl.pathname = "/postgres";

  const admin = createDb(maintenanceUrl.toString());
  try {
    const name = sql.identifier(TEST_DATABASE_NAME);
    if (process.env.OWNBOT_TEST_KEEP_DATABASES === "1") {
      const [existing] = await admin.db.execute<{ exists: boolean }>(
        sql`select exists(select 1 from pg_database where datname = ${TEST_DATABASE_NAME}) as exists`,
      );
      if (!existing?.exists) await admin.db.execute(sql`create database ${name}`);
    } else {
      await admin.db.execute(sql`drop database if exists ${name} with (force)`);
      await admin.db.execute(sql`create database ${name}`);
    }
  } finally {
    await admin.close();
  }

  const handle = createDb(url);
  try {
    // The name check above reads the URL; this asks the server which database it connected to.
    const [row] = await handle.db.execute<{ name: string }>(
      sql`select current_database() as name`,
    );
    if (row?.name !== TEST_DATABASE_NAME) {
      throw new Error(
        `refusing to migrate: connected to "${row?.name}" for URL database "${databaseNameOf(url)}"`,
      );
    }
    await migrate(handle.db, { migrationsFolder });
  } finally {
    await handle.close();
  }
}
