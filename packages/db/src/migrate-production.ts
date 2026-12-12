import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDb } from "./client.ts";

const handle = createDb();
try {
  const migrationsFolder = fileURLToPath(new URL("../drizzle/", import.meta.url));
  await handle.db.transaction(async (lock) => {
    await lock.execute(sql`select pg_advisory_xact_lock(hashtext('ownbot.drizzle.migrations'))`);
    await migrate(handle.db, { migrationsFolder });
  });
  process.stdout.write("OwnBot migrations applied.\n");
} catch {
  process.stderr.write("OwnBot migration failed. Verify the database is initialized and the migration role owns the database.\n");
  process.exitCode = 1;
} finally {
  await handle.close();
}
