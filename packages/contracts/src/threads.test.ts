import { describe, expect, test } from "vitest";
import { THREAD_AUTO_TITLE_MAX_LENGTH, shortThreadTitle, ThreadListQuerySchema, ThreadPageSchema } from "./threads.ts";

test("accepts a server sync time and keeps older thread pages compatible", () => {
  const syncedAt = "2026-12-22T12:01:02.123456Z";
  expect(ThreadListQuerySchema.parse({ changedSince: syncedAt, limit: "100" })).toEqual({ changedSince: syncedAt, limit: 100 });
  expect(ThreadListQuerySchema.parse({})).toEqual({ limit: 30 });
  const page = { threads: [], nextCursor: null };
  expect(ThreadPageSchema.parse({ ...page, syncedAt })).toEqual({ ...page, syncedAt });
  expect(ThreadPageSchema.parse(page)).toEqual(page);
  for (const value of ["yesterday", "2026-12-22", "0000-01-01T00:00:00Z", "2026-12-22T12:01:02"]) {
    expect(ThreadListQuerySchema.safeParse({ changedSince: value }).success).toBe(false);
    expect(ThreadPageSchema.safeParse({ ...page, syncedAt: value }).success).toBe(false);
  }
});

describe("shortThreadTitle", () => {
  test("keeps a short text as is", () => {
    expect(shortThreadTitle("Plan a trip")).toBe("Plan a trip");
  });

  test("collapses whitespace and newlines", () => {
    expect(shortThreadTitle("  one\n\n two\t three  ")).toBe("one two three");
  });

  test("cuts long text to THREAD_AUTO_TITLE_MAX_LENGTH characters ending in an ellipsis", () => {
    const title = shortThreadTitle("word ".repeat(100));
    expect(Array.from(title ?? "").length).toBeLessThanOrEqual(THREAD_AUTO_TITLE_MAX_LENGTH);
    expect(title?.endsWith("…")).toBe(true);
    expect(title).not.toContain(" …");
  });

  test("never splits a surrogate pair", () => {
    expect(shortThreadTitle("😀".repeat(THREAD_AUTO_TITLE_MAX_LENGTH + 5))).toBe(
      `${"😀".repeat(THREAD_AUTO_TITLE_MAX_LENGTH - 1)}…`,
    );
    expect(shortThreadTitle("😀".repeat(THREAD_AUTO_TITLE_MAX_LENGTH))).toBe("😀".repeat(THREAD_AUTO_TITLE_MAX_LENGTH));
  });

  test("keeps text of any language", () => {
    expect(shortThreadTitle("Xin chào, bạn khỏe không?")).toBe("Xin chào, bạn khỏe không?");
    expect(shortThreadTitle("東京で週末に何をする?")).toBe("東京で週末に何をする?");
  });

  test("is undefined when no text is left", () => {
    expect(shortThreadTitle("")).toBeUndefined();
    expect(shortThreadTitle("  \n\t ")).toBeUndefined();
  });
});
