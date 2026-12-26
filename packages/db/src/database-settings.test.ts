import { expect, test } from "vitest";
import { readDatabaseSettings } from "./database-settings.ts";

const url = "postgres://localhost/ownbot_test";

test("defaults to ten DML connections and the same DSN for LISTEN", () => {
  expect(readDatabaseSettings(url, {})).toEqual({ poolMax: 10, realtimeUrl: url });
});

test("validates separate pool and realtime settings without displaying credentials", () => {
  expect(readDatabaseSettings(url, {
    DB_POOL_MAX: " 2 ", REALTIME_DATABASE_URL: " postgresql://localhost:5433/ownbot_test ",
  })).toEqual({ poolMax: 2, realtimeUrl: "postgresql://localhost:5433/ownbot_test" });
  for (const invalid of ["0", "-1", "1.5", "1e2", "9007199254740992"]) {
    expect(() => readDatabaseSettings(url, { DB_POOL_MAX: invalid })).toThrow(/DB_POOL_MAX/);
  }
  for (const invalid of ["https://secret@localhost/", "postgres:invalid"]) {
    expect(() => readDatabaseSettings(url, { REALTIME_DATABASE_URL: invalid }))
      .toThrow(/^REALTIME_DATABASE_URL must be a Postgres URL$/);
  }
});
