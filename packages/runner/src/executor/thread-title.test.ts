import { describe, expect, test } from "vitest";
import { THREAD_AUTO_TITLE_MAX_LENGTH } from "@ownbot/contracts";
import { cleanGeneratedTitle } from "./thread-title.ts";

describe("cleanGeneratedTitle", () => {
  test("keeps a plain title", () => {
    expect(cleanGeneratedTitle("Trip to Hue")).toBe("Trip to Hue");
    expect(cleanGeneratedTitle("Chuyến đi Huế 3 ngày")).toBe("Chuyến đi Huế 3 ngày");
    expect(cleanGeneratedTitle("東京の週末プラン")).toBe("東京の週末プラン");
  });

  test("drops quotes, markdown, a Title label and trailing punctuation", () => {
    expect(cleanGeneratedTitle('"Trip to Hue."')).toBe("Trip to Hue");
    expect(cleanGeneratedTitle("**Title:** Trip to Hue")).toBe("Trip to Hue");
    expect(cleanGeneratedTitle("Title: “Kế hoạch du lịch”")).toBe("Kế hoạch du lịch");
    expect(cleanGeneratedTitle("# Trip to Hue!")).toBe("Trip to Hue");
    expect(cleanGeneratedTitle("`Trip`")).toBe("Trip");
  });

  test("takes the first non-empty line", () => {
    expect(cleanGeneratedTitle("\n\n  Trip to Hue  \nThis title sums up the chat.")).toBe("Trip to Hue");
  });

  test("removes control and bidi characters", () => {
    expect(cleanGeneratedTitle("Trip\u0000 to‮ Hue\u0007")).toBe("Trip to Hue");
  });

  test("is cut like any automatic title", () => {
    const title = cleanGeneratedTitle("word ".repeat(40));
    expect(Array.from(title ?? "").length).toBeLessThanOrEqual(THREAD_AUTO_TITLE_MAX_LENGTH);
    expect(title?.endsWith("…")).toBe(true);
  });

  test("is undefined when nothing is left", () => {
    expect(cleanGeneratedTitle("")).toBeUndefined();
    expect(cleanGeneratedTitle("  \n \n")).toBeUndefined();
    expect(cleanGeneratedTitle('"" ...')).toBeUndefined();
    expect(cleanGeneratedTitle("Title:")).toBeUndefined();
  });
});
