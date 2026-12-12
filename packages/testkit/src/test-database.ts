/**
 * Database tests run against a dedicated database on the configured server, never the app/dev
 * database. Only a database with exactly this name is accepted.
 */
export const TEST_DATABASE_NAME = "ownbot_test";

/** docker-compose.yml Postgres; CI sets TEST_DATABASE_URL to its service container. */
const DEFAULT_TEST_DATABASE_URL = `postgres://postgres:postgres@localhost:5432/${TEST_DATABASE_NAME}`;

/** Database name the way postgres.js reads it from a URL: the path without its leading slash. */
export function databaseNameOf(url: string): string {
  return new URL(url).pathname.slice(1);
}

export function assertTestDatabaseUrl(url: string): void {
  const name = databaseNameOf(url);
  if (name !== TEST_DATABASE_NAME) {
    throw new Error(
      `refusing to run database tests against database "${name}": only "${TEST_DATABASE_NAME}" is allowed (set TEST_DATABASE_URL)`,
    );
  }
  // postgres.js sends unknown query parameters as startup parameters after `database`
  // (src/connection.js StartupMessage), so `?database=` would override the path.
  if (new URL(url).searchParams.has("database")) {
    throw new Error(
      "refusing to run database tests: name the database in the URL path, not a database parameter",
    );
  }
}

/** The test database URL; throws unless it names the test database. */
export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL || DEFAULT_TEST_DATABASE_URL;
  assertTestDatabaseUrl(url);
  return url;
}
