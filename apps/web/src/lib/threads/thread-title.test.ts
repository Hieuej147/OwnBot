import { describe, expect, test } from "vitest";
import type { ThreadMessage } from "@assistant-ui/core";
import { THREAD_AUTO_TITLE_MAX_LENGTH } from "@ownbot/contracts";
import { rowToThreadMessage } from "@ownbot/client-core";
import { deriveThreadTitle } from "./thread-title.js";

function message(role: "user" | "assistant", content: string): ThreadMessage {
  return rowToThreadMessage({ id: crypto.randomUUID(), role, content, createdAt: new Date() });
}

describe("deriveThreadTitle", () => {
  test("is the first user message", () => {
    expect(
      deriveThreadTitle([message("user", "Plan a trip"), message("assistant", "Where to?")]),
    ).toBe("Plan a trip");
  });

  test("skips assistant messages that come first", () => {
    expect(deriveThreadTitle([message("assistant", "Welcome"), message("user", "Hi")])).toBe("Hi");
  });

  test("is cut like the server's title", () => {
    const title = deriveThreadTitle([message("user", "  Xin chào\n\n bạn ".repeat(20))]);
    expect(Array.from(title ?? "").length).toBeLessThanOrEqual(THREAD_AUTO_TITLE_MAX_LENGTH);
    expect(title?.startsWith("Xin chào bạn Xin chào")).toBe(true);
    expect(title?.endsWith("…")).toBe(true);
  });

  test("is undefined without a user message or without text", () => {
    expect(deriveThreadTitle([])).toBeUndefined();
    expect(deriveThreadTitle([message("assistant", "hello")])).toBeUndefined();
    expect(deriveThreadTitle([message("user", "  \n ")])).toBeUndefined();
  });
});
