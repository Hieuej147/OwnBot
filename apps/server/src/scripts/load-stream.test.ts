import { describe, expect, test } from "vitest";
import { assertLoadDatabaseName } from "./load-stream.ts";

describe("assertLoadDatabaseName", () => {
  test("accepts only ownbot_load_ and 32 hex digits", () => {
    expect(() => assertLoadDatabaseName(`ownbot_load_${"0a".repeat(16)}`)).not.toThrow();
  });

  test.each([
    "ownbot",
    "ownbot_test",
    "postgres",
    "ownbot_load_",
    `ownbot_load_${"0a".repeat(15)}`,
    `ownbot_load_${"0A".repeat(16)}`,
    `ownbot_load_${"0a".repeat(16)}; drop database ownbot`,
    `x_ownbot_load_${"0a".repeat(16)}`,
  ])("refuses %j", (name) => {
    expect(() => assertLoadDatabaseName(name)).toThrow(/refusing to use database/);
  });
});
