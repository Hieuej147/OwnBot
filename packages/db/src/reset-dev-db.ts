import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { fileURLToPath } from "node:url";
import { createDb } from "./client.ts";

/** Only the dedicated local development database; never infer a target from a fallback URL. */
export function validateDevDatabaseUrl(raw: string | undefined): URL {
  let url: URL;
  try { url = new URL(raw ?? ""); } catch { throw new Error("An explicit local ownbot_dev DATABASE_URL is required"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || (url.port && url.port !== "5432") || url.username !== "postgres" || url.pathname !== "/ownbot_dev" || url.search || url.hash) throw new Error("Reset is restricted to postgres on loopback port 5432, database ownbot_dev");
  return url;
}

/** Invoked only by the user's explicit CLI confirmation. Tests exercise validation without reset. */
export async function resetDevelopmentDatabase(raw: string, confirmation: string) {
  const target = validateDevDatabaseUrl(raw);
  if (confirmation !== "reset-ownbot-dev") throw new Error("Explicit reset-ownbot-dev confirmation is required");
  const adminUrl = new URL(target); adminUrl.pathname = "/postgres";
  const admin = createDb(adminUrl.href);
  try {
    const [active] = await admin.db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = 'ownbot_dev'`);
    if (active!.n) throw new Error("Stop all API, worker and database clients connected to ownbot_dev before resetting");
    await admin.db.execute(sql`drop database if exists ownbot_dev`);
    await admin.db.execute(sql`create database ownbot_dev`);
  } finally { await admin.close(); }
  const handle = createDb(target.href);
  try { await migrate(handle.db, { migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) }); }
  finally { await handle.close(); }
}
