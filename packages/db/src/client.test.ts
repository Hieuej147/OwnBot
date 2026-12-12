import { afterEach, describe, expect, test, vi } from "vitest";
import { createDb } from "./client.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("createDb connection string", () => {
  test("throws when DATABASE_URL is not set instead of falling back to a default URL", () => {
    vi.stubEnv("DATABASE_URL", undefined);
    expect(() => createDb()).toThrow("DATABASE_URL is required");
  });

  test("throws when DATABASE_URL is empty", () => {
    vi.stubEnv("DATABASE_URL", "");
    expect(() => createDb()).toThrow("DATABASE_URL is required");
  });

  test("an explicit connection string does not need DATABASE_URL", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    // postgres.js connects lazily: no query, no connection attempt.
    const handle = createDb("postgres://user:pass@127.0.0.1:9/none");
    await handle.close();
  });
});
