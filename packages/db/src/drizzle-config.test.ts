import { afterEach, describe, expect, test, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("drizzle.config.ts", () => {
  test("throws when DATABASE_URL is not set instead of falling back to a default URL", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    await expect(import("../drizzle.config.ts")).rejects.toThrow("DATABASE_URL is required");
  });

  test("throws when DATABASE_URL is empty", async () => {
    vi.stubEnv("DATABASE_URL", "");
    await expect(import("../drizzle.config.ts")).rejects.toThrow("DATABASE_URL is required");
  });

  test("uses DATABASE_URL as the migration target", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://user:pass@db.internal:5432/app");
    const { default: config } = await import("../drizzle.config.ts");
    expect(config).toMatchObject({
      dbCredentials: { url: "postgres://user:pass@db.internal:5432/app" },
    });
  });
});
