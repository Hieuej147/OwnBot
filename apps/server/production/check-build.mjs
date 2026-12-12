import { access } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

await import("../src/index.ts");
await import("../../worker/src/index.ts");
await import("../../supervisor/src/main.ts");

const db = new URL("../../../packages/db/", import.meta.url);
const require = createRequire(new URL("package.json", db));
const { readMigrationFiles } = require("drizzle-orm/migrator");
const migrations = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("drizzle/", db)) });
if (migrations.length === 0) throw new Error("The Drizzle migration journal is empty.");

await access(new URL("../../web/dist/index.html", import.meta.url));
process.stdout.write(`Production module imports, ${migrations.length} migrations and web output verified.\n`);
