/**
 * Require an explicit connection URL so a process can't accidentally use a local database.
 * Tests supply their own URL through packages/testkit/src/pin-test-env.ts.
 */
export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required (see .env.example)");
  }
  return url;
}
