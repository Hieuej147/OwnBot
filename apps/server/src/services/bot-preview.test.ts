import { describe, expect, test } from "vitest";
import { BOT_PREVIEW_MAX_LENGTH, botPreview } from "./bot-preview.ts";

describe("botPreview", () => {
  test("keeps a short message as written", () => {
    expect(botPreview("Hello there")).toBe("Hello there");
  });

  test("uses the A2UI button label even when the action contains a long form value", () => {
    const action = JSON.stringify({
      type: "a2ui_action", surfaceId: "5fcededc-131c-495b-8965-63ed108461eb", revision: 2,
      componentId: "submit", action: "submit_feedback", label: "Send feedback",
      context: { feedback: "private form text ".repeat(100) },
    });
    expect(botPreview(action)).toBe("Send feedback");
  });

  test("returns null for no text, empty text and text with nothing printable", () => {
    expect(botPreview(null)).toBeNull();
    expect(botPreview("")).toBeNull();
    expect(botPreview(" \n\t\u0000 ")).toBeNull();
  });

  test("collapses newlines, tabs and control characters into single spaces", () => {
    expect(botPreview("line one\n\nline\ttwo\u0000end")).toBe("line one line two end");
  });

  test("allows exactly the maximum length and shortens one character more with an ellipsis", () => {
    const exact = "a".repeat(BOT_PREVIEW_MAX_LENGTH);
    expect(botPreview(exact)).toBe(exact);

    const over = botPreview("a".repeat(BOT_PREVIEW_MAX_LENGTH + 1));
    expect(over).toHaveLength(BOT_PREVIEW_MAX_LENGTH);
    expect(over?.endsWith("…")).toBe(true);
  });

  test("never exceeds the maximum in UTF-16 units, also for astral characters", () => {
    const preview = botPreview("😀".repeat(500));
    expect(preview!.length).toBeLessThanOrEqual(BOT_PREVIEW_MAX_LENGTH);
    expect(preview).toMatch(/^(?:😀)+…$/u);
  });

  test("does not split an emoji sequence or a decomposed letter at the cut", () => {
    const family = "👨‍👩‍👧";
    const cut = botPreview(family.repeat(100))!;
    expect(cut.slice(0, -1)).toBe(family.repeat((cut.length - 1) / family.length));

    const decomposed = "é";
    const accented = botPreview(decomposed.repeat(200))!;
    expect(accented.slice(0, -1)).toBe(decomposed.repeat((accented.length - 1) / decomposed.length));
  });

  test("keeps Vietnamese text and markup characters as plain text", () => {
    expect(botPreview("Xin chào <b>bạn</b> **đậm**")).toBe("Xin chào <b>bạn</b> đậm");
    expect(botPreview("## Title **bold**\n`code`, 2 * 3 * 4 and snake_case_name")).toBe("Title bold code, 2 * 3 * 4 and snake_case_name");
  });
});
