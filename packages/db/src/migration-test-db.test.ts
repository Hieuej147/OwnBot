import { describe, expect, test } from "vitest";
import { assertScratchDatabaseName } from "./migration-test-db.ts";

describe("migration scratch database guard", () => {
  test("accepts only the exact generated scratch namespace", () => {
    expect(() => assertScratchDatabaseName(`ownbot_migration_${"a".repeat(32)}`)).not.toThrow();
    for (const name of ["postgres", "ownbot", "ownbot_dev", "ownbot_test", "ownbot_migration_", `ownbot_migration_${"g".repeat(32)}`, `ownbot_migration_${"a".repeat(32)}_dev`]) {
      expect(() => assertScratchDatabaseName(name)).toThrow("Refusing to drop");
    }
  });
});
