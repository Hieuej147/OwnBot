import { pathToFileURL } from "node:url";
import { createBackgroundJobPool, GraphileJobPublisher } from "@ownbot/adapters";
import { resetDevelopmentDatabase, validateDevDatabaseUrl } from "@ownbot/db";

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--dry-run" && arg !== "--confirm=reset-ownbot-dev") || args.length > 1) throw new Error("Use --dry-run or --confirm=reset-ownbot-dev");
  const url = validateDevDatabaseUrl(process.env.DATABASE_URL);
  if (args[0] !== "--confirm=reset-ownbot-dev") {
    process.stdout.write("Dry run: replace only local ownbot_dev, apply Drizzle migrations and initialize Graphile. No database connection opened. Stop API/workers before confirmed reset.\n");
    return;
  }
  await resetDevelopmentDatabase(url.href, "reset-ownbot-dev");
  const pool = createBackgroundJobPool({ connectionString: url.href, report: () => {} });
  const publisher = new GraphileJobPublisher(pool, () => {});
  try { await publisher.initialize(); }
  finally { await publisher.close(); await pool.end(); }
  process.stdout.write("Local ownbot_dev reset complete. API startup creates the configured development user.\n");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main().catch(() => { process.stderr.write("Development reset failed. Verify the explicit target and stop connected API/workers.\n"); process.exitCode = 1; });
