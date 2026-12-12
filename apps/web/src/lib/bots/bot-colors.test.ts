import { describe, expect, it } from "vitest";
import { AVATAR_COLORS } from "@ownbot/contracts";
import { avatarPalette } from "../avatar/avatar";
import { BOT_COLORS } from "./bot-colors";

describe("BOT_COLORS", () => {
  it("only holds #rrggbb values the server accepts, each once", () => {
    const values = BOT_COLORS.map((color) => color.value);
    for (const value of values) expect(value).toMatch(/^#[0-9a-f]{6}$/);
    expect(new Set(values).size).toBe(values.length);
    expect(new Set(BOT_COLORS.map((color) => color.name)).size).toBe(BOT_COLORS.length);
  });

  it("is the 9 catalogue colours, Graphite (the server default) first", () => {
    expect(BOT_COLORS.map((color) => color.name)).toEqual([
      "Graphite",
      "Coral",
      "Amber",
      "Lemon",
      "Green",
      "Teal",
      "Blue",
      "Violet",
      "Pink",
    ]);
    expect(BOT_COLORS[0]?.value).toBe("#6b6b66");
    expect(new Set(BOT_COLORS.map((color) => color.value))).toEqual(
      new Set(AVATAR_COLORS.map((color) => color.hex)),
    );
  });

  it("is used as is by the avatar (no fallback to the default)", () => {
    for (const { value } of BOT_COLORS) expect(avatarPalette(value).color).toBe(value);
  });
});
