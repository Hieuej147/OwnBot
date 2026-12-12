import { expect, test } from "vitest";
import { validateDevDatabaseUrl } from "./reset-dev-db.ts";
test("development reset accepts only the dedicated local database without overrides", () => {
  expect(validateDevDatabaseUrl("postgres://postgres:example@127.0.0.1:5432/ownbot_dev").pathname).toBe("/ownbot_dev");
  for (const raw of [undefined, "", "postgres://postgres@127.0.0.1/postgres", "postgres://postgres@localhost/ownbot_test", "postgres://postgres@localhost/ownbot_migration_123", "postgres://postgres@db.example/ownbot_dev", "postgres://postgres@localhost:5433/ownbot_dev", "postgres://postgres@localhost/ownbot_dev?database=postgres", "postgres://postgres@localhost/ownbot_dev#postgres", "postgres://other@localhost/ownbot_dev", "https://postgres@localhost/ownbot_dev"]) expect(() => validateDevDatabaseUrl(raw)).toThrow();
});
