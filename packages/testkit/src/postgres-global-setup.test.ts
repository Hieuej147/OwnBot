import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), close: vi.fn(), migrate: vi.fn() }));
vi.mock("@ownbot/db", () => ({ createDb: () => ({ db: { execute: mocks.execute }, close: mocks.close }) }));
vi.mock("drizzle-orm/postgres-js/migrator", () => ({ migrate: mocks.migrate }));
import { setup } from "./postgres-global-setup.ts";

describe("database-preserving test setup", () => {
  const queries: string[] = [];
  beforeEach(() => {
    vi.clearAllMocks();
    queries.length = 0;
    vi.stubEnv("VERIFY_DATABASE", "1");
    vi.stubEnv("OWNBOT_TEST_KEEP_DATABASES", "1");
    vi.stubEnv("TEST_DATABASE_URL", "postgres://test:test@localhost/ownbot_test");
    mocks.execute.mockImplementation(async (query: SQL) => {
      const text = new PgDialect().sqlToQuery(query).sql;
      queries.push(text);
      if (text.includes("current_database")) return [{ name: "ownbot_test" }];
      return [{ exists: true }];
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  test("migrates an existing dedicated database without issuing DROP or CREATE", async () => {
    await setup();
    expect(queries).toHaveLength(2);
    expect(queries.some((query) => /drop|create/i.test(query))).toBe(false);
    expect(mocks.migrate).toHaveBeenCalledOnce();
    expect(mocks.close).toHaveBeenCalledTimes(2);
  });

  test("checks the actual database name before running migrations", async () => {
    mocks.execute.mockResolvedValue([{ name: "postgres", exists: true }]);
    await expect(setup()).rejects.toThrow("refusing to migrate");
    expect(mocks.migrate).not.toHaveBeenCalled();
    expect(mocks.close).toHaveBeenCalledTimes(2);
  });

  test("refuses an application database before opening a connection", async () => {
    vi.stubEnv("TEST_DATABASE_URL", "postgres://test:test@localhost/ownbot_dev");
    await expect(setup()).rejects.toThrow("refusing to run database tests");
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
