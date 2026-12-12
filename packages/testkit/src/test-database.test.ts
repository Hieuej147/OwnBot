import { afterEach, describe, expect, test, vi } from "vitest";
import { TEST_DATABASE_NAME, assertTestDatabaseUrl, testDatabaseUrl } from "./test-database.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("test database guard", () => {
  test("accepts a URL that names the test database", () => {
    expect(() =>
      assertTestDatabaseUrl(`postgres://u:p@db.internal:6543/${TEST_DATABASE_NAME}?sslmode=require`),
    ).not.toThrow();
  });

  test.each([
    ["the dev database", "postgres://postgres:postgres@localhost:5432/postgres"],
    ["no database at all", "postgres://postgres:postgres@localhost:5432"],
    ["a similar name", `postgres://postgres:postgres@localhost:5432/${TEST_DATABASE_NAME}_old`],
    ["an encoded name", "postgres://postgres:postgres@localhost:5432/ownbot%5Ftest"],
    [
      "a database parameter overriding the path",
      `postgres://postgres:postgres@localhost:5432/${TEST_DATABASE_NAME}?database=postgres`,
    ],
  ])("refuses %s", (_label, url) => {
    expect(() => assertTestDatabaseUrl(url)).toThrow("refusing to run database tests");
  });

  test("ignores DATABASE_URL and defaults to the docker-compose test database", () => {
    vi.stubEnv("DATABASE_URL", "postgres://postgres:postgres@localhost:5432/postgres");
    vi.stubEnv("TEST_DATABASE_URL", undefined);
    expect(testDatabaseUrl()).toBe(
      `postgres://postgres:postgres@localhost:5432/${TEST_DATABASE_NAME}`,
    );
  });

  test("refuses a TEST_DATABASE_URL that points at another database", () => {
    vi.stubEnv("TEST_DATABASE_URL", "postgres://postgres:postgres@localhost:5432/postgres");
    expect(() => testDatabaseUrl()).toThrow('against database "postgres"');
  });
});
