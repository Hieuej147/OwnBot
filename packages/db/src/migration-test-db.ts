import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDb, databaseUrl, type DatabaseHandle } from "./client.ts";

/**
 * Helpers for migration tests: each test gets its own throwaway database on the configured
 * (test) server, so it can hold data written under an old schema. Not exported from index.ts;
 * tests in other packages import it as @ownbot/db/migration-test-db.
 */

export const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

export interface ScratchDatabase {
  handle: DatabaseHandle;
  url: string;
  drop(): Promise<void>;
}

export function assertScratchDatabaseName(name: string): void {
  if (!/^ownbot_migration_[0-9a-f]{32}$/.test(name)) {
    throw new Error("Refusing to drop a database without a migration scratch name");
  }
}

/** Creates `ownbot_migration_<uuid>`; the configured database only issues CREATE/DROP DATABASE. */
export async function createScratchDatabase(e2eUrl?: string): Promise<ScratchDatabase> {
  const configuredUrl = new URL(e2eUrl ?? databaseUrl());
  const source = e2eUrl === undefined ? "/ownbot_test" : "/ownbot_e2e";
  if (configuredUrl.pathname !== source || configuredUrl.searchParams.has("database")) {
    throw new Error(`refusing to create a scratch database outside ${source.slice(1)}`);
  }
  const name = `ownbot_migration_${crypto.randomUUID().replaceAll("-", "")}`;
  assertScratchDatabaseName(name);
  const admin = createDb(configuredUrl.toString());
  await admin.db.execute(sql`create database ${sql.identifier(name)}`);
  const url = new URL(configuredUrl);
  url.pathname = `/${name}`;
  const handle = createDb(url.toString());
  return {
    handle,
    url: url.toString(),
    async drop() {
      try {
        await handle.close();
      } finally {
        try {
          assertScratchDatabaseName(name);
          if (process.env.OWNBOT_TEST_KEEP_DATABASES !== "1") {
            await admin.db.execute(sql`drop database if exists ${sql.identifier(name)} with (force)`);
          }
        } finally { await admin.close(); }
      }
    },
  };
}

/** Runs the production migrator against an isolated database owned by a test. */
export async function migrateScratchDatabase(scratch: ScratchDatabase): Promise<void> {
  assertScratchDatabaseName(new URL(scratch.url).pathname.slice(1));
  await migrate(scratch.handle.db, { migrationsFolder });
}

/**
 * Applies the first `count` migrations and records them the way the drizzle migrator does, so a
 * later migrate() applies only the remaining ones.
 */
export async function applyMigrationsBefore(handle: DatabaseHandle, count: number): Promise<void> {
  const { db } = handle;
  await db.execute(sql`create schema drizzle`);
  await db.execute(
    sql`create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)`,
  );
  await applyMigrationsThrough(handle, count);
}

/**
 * After applyMigrationsBefore: applies the next migrations up to the first `count` in all, recorded
 * the same way. For a test of one migration whose later migrations would rewrite its rows.
 */
export async function applyMigrationsThrough(handle: DatabaseHandle, count: number): Promise<void> {
  const { db } = handle;
  const [recorded] = await db.execute<{ n: number }>(sql`select count(*)::int as n from drizzle.__drizzle_migrations`);
  const before = readMigrationFiles({ migrationsFolder }).slice(recorded?.n ?? 0, count);
  for (const migration of before) {
    // One transaction per migration, as drizzle's migrator runs them: ON COMMIT DROP temp tables live through it.
    await db.transaction(async (tx) => {
      for (const statement of migration.sql) {
        await tx.execute(sql.raw(statement));
      }
      await tx.execute(
        sql`insert into drizzle.__drizzle_migrations (hash, created_at) values (${migration.hash}, ${migration.folderMillis})`,
      );
    });
  }
}
