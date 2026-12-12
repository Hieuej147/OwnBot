import { describe, expect, test } from "vitest";
import {
  AVATAR_ACCESSORIES,
  AVATAR_COLORS,
  AVATAR_FACES,
  AVATAR_SHAPES,
  AVATAR_V1_ACCESSORIES,
  AVATAR_V1_FACES,
  AVATAR_V1_SHAPES,
  AVATAR_V2_ACCESSORIES,
  AVATAR_V2_FACES,
  AVATAR_V2_SHAPES,
  AvatarConfigSchema,
  DEFAULT_BOT_COLOR,
  avatarFromSeed,
  avatarFromSeedV2,
  resolveAvatar,
  seedFromBotId,
} from "./avatar.ts";

describe("avatar catalogue", () => {
  // Append-only: a change here means stored avatars stop validating.
  test("keeps its ids and order", () => {
    expect(AVATAR_SHAPES).toEqual([
      "round", "soft", "hex", "pebble", "capsule", "clover",
      "bun", "bean", "tuft", "petal", "gem", "loaf", "spark", "blob",
    ]);
    expect(AVATAR_FACES).toEqual(["dots", "ovals", "wide", "sleepy", "bar", "bead", "block", "visor", "crescent", "slit"]);
    expect(AVATAR_ACCESSORIES).toEqual(["none", "antenna", "sprout", "cap", "leaf", "halo", "ears"]);
    expect(AVATAR_COLORS.map((color) => [color.name, color.hex])).toEqual([
      ["Coral", "#e8604c"],
      ["Amber", "#f2a33a"],
      ["Lemon", "#e3cf45"],
      ["Green", "#4fb173"],
      ["Teal", "#3aa3c4"],
      ["Blue", "#4c6fe0"],
      ["Violet", "#8b5cf6"],
      ["Pink", "#e46fa8"],
      ["Graphite", "#6b6b66"],
    ]);
  });

  test("the default bot colour is Graphite", () => {
    expect(AVATAR_COLORS.find((color) => color.hex === DEFAULT_BOT_COLOR)?.name).toBe("Graphite");
  });

  // The seed pools are frozen: a change here changes what every seed stands for.
  test("the v1 pool is the original catalogue and the v2 pool is fixed", () => {
    expect(AVATAR_V1_SHAPES).toEqual(["round", "soft", "hex", "pebble", "capsule", "clover"]);
    expect(AVATAR_V1_FACES).toEqual(["dots", "ovals", "wide", "sleepy"]);
    expect(AVATAR_V1_ACCESSORIES).toEqual(["none", "antenna", "sprout", "cap"]);
    expect(AVATAR_V2_SHAPES).toEqual(["bun", "bean", "tuft", "petal", "gem", "loaf", "spark", "blob"]);
    expect(AVATAR_V2_FACES).toEqual(["bar", "bead", "block", "visor", "crescent", "slit"]);
    expect(AVATAR_V2_ACCESSORIES).toEqual(["none", "antenna", "leaf", "halo", "ears"]);
  });

  test("every pool id is in the catalogue", () => {
    for (const shape of [...AVATAR_V1_SHAPES, ...AVATAR_V2_SHAPES]) expect(AVATAR_SHAPES).toContain(shape);
    for (const face of [...AVATAR_V1_FACES, ...AVATAR_V2_FACES]) expect(AVATAR_FACES).toContain(face);
    for (const accessory of [...AVATAR_V1_ACCESSORIES, ...AVATAR_V2_ACCESSORIES]) expect(AVATAR_ACCESSORIES).toContain(accessory);
  });
});

describe("avatarFromSeed", () => {
  // These seed-to-avatar pairs pin the appearance that existing bots get from their stored seeds.
  // If one fails, the catalogue order or the rng changed: existing bots would change their look.
  test.each([
    ["000000", { shape: "soft", face: "dots", accessory: "none", color: "#f2a33a" }],
    ["ffffff", { shape: "pebble", face: "ovals", accessory: "antenna", color: "#4fb173" }],
    ["5f2c1a", { shape: "clover", face: "ovals", accessory: "sprout", color: "#e8604c" }],
    ["123abc", { shape: "clover", face: "ovals", accessory: "none", color: "#e8604c" }],
    ["a1b2c3", { shape: "clover", face: "ovals", accessory: "none", color: "#4c6fe0" }],
    ["deadbe", { shape: "round", face: "ovals", accessory: "antenna", color: "#3aa3c4" }],
    ["00ff00", { shape: "hex", face: "sleepy", accessory: "sprout", color: "#e8604c" }],
    ["7e57c2", { shape: "pebble", face: "sleepy", accessory: "sprout", color: "#8b5cf6" }],
  ])("seed %s gives the golden avatar", (seed, expected) => {
    expect(avatarFromSeed(seed)).toEqual(expected);
  });

  test("the same seed always gives the same avatar", () => {
    for (const seed of ["000001", "abcdef", "c0ffee"]) {
      expect(avatarFromSeed(seed)).toEqual(avatarFromSeed(seed));
    }
  });

  test("rejects a seed that is not 6 lower-case hex chars", () => {
    for (const seed of ["", "abc", "ABCDEF", "abcdefa", "zzzzzz"]) {
      expect(() => avatarFromSeed(seed)).toThrow("invalid avatar seed");
    }
  });
});

describe("avatarFromSeedV2", () => {
  // Golden values, cross-checked against an independent re-implementation of mulberry32 over the
  // v2 pools. If one fails, a pool or the rng changed: bots without a stored avatar change their look.
  test.each([
    ["000000", { shape: "tuft", face: "bar", accessory: "antenna", color: "#f2a33a" }],
    ["ffffff", { shape: "gem", face: "block", accessory: "leaf", color: "#4fb173" }],
    ["5f2c1a", { shape: "blob", face: "block", accessory: "halo", color: "#e8604c" }],
    ["123abc", { shape: "blob", face: "block", accessory: "none", color: "#e8604c" }],
    ["a1b2c3", { shape: "blob", face: "block", accessory: "none", color: "#4c6fe0" }],
    ["deadbe", { shape: "bun", face: "bead", accessory: "leaf", color: "#3aa3c4" }],
    ["00ff00", { shape: "petal", face: "crescent", accessory: "leaf", color: "#e8604c" }],
    ["7e57c2", { shape: "loaf", face: "crescent", accessory: "leaf", color: "#8b5cf6" }],
  ])("seed %s gives the golden v2 avatar", (seed, expected) => {
    expect(avatarFromSeedV2(seed)).toEqual(expected);
  });

  test("draws the same colour as v1 for a seed: only the parts change", () => {
    for (const seed of ["000001", "abcdef", "c0ffee", "5f2c1a"]) {
      expect(avatarFromSeedV2(seed).color).toBe(avatarFromSeed(seed).color);
    }
  });

  test("only draws v2 parts", () => {
    for (let n = 0; n < 2000; n++) {
      const avatar = avatarFromSeedV2(((n * 2654435761) >>> 8).toString(16).padStart(6, "0").slice(-6));
      expect(AVATAR_V2_SHAPES).toContain(avatar.shape);
      expect(AVATAR_V2_FACES).toContain(avatar.face);
      expect(AVATAR_V2_ACCESSORIES).toContain(avatar.accessory);
    }
  });

  test("rejects a malformed seed", () => {
    expect(() => avatarFromSeedV2("ABCDEF")).toThrow("invalid avatar seed");
  });
});

describe("seedFromBotId", () => {
  test("is the first 6 hex chars of the uuid, lower-cased", () => {
    expect(seedFromBotId("5F2C1A90-1234-4abc-8def-000000000000")).toBe("5f2c1a");
    expect(seedFromBotId("0a-1b-2c3d4e5f")).toBe("0a1b2c");
  });
});

describe("resolveAvatar", () => {
  const id = "5f2c1a90-1234-4abc-8def-000000000000";

  test("returns the stored config as is", () => {
    const avatar = { seed: null, shape: "hex", face: "wide", accessory: "cap" } as const;
    expect(resolveAvatar({ id, avatar })).toEqual(avatar);
  });

  test("derives the v2 parts from the bot id when nothing is stored", () => {
    // Golden seed 5f2c1a of avatarFromSeedV2 (v1 drew clover / ovals / sprout: such bots change look once).
    expect(resolveAvatar({ id, avatar: null })).toEqual({
      seed: "5f2c1a",
      shape: "blob",
      face: "block",
      accessory: "halo",
    });
  });

  test("returns a stored v1 config as is (the web draws it as its v2 counterpart)", () => {
    const avatar = { seed: "5f2c1a", shape: "clover", face: "ovals", accessory: "sprout" } as const;
    expect(resolveAvatar({ id, avatar })).toEqual(avatar);
  });
});

describe("AvatarConfigSchema", () => {
  const valid = { seed: "5f2c1a", shape: "round", face: "dots", accessory: "none" };

  test("accepts a seeded and a custom config", () => {
    expect(AvatarConfigSchema.parse(valid)).toEqual(valid);
    expect(AvatarConfigSchema.parse({ ...valid, seed: null })).toEqual({ ...valid, seed: null });
  });

  test("accepts v2 parts, and v1 and v2 parts mixed", () => {
    const v2 = { seed: "5f2c1a", shape: "blob", face: "block", accessory: "halo" };
    expect(AvatarConfigSchema.parse(v2)).toEqual(v2);
    expect(AvatarConfigSchema.parse({ seed: null, shape: "round", face: "visor", accessory: "ears" }).face).toBe("visor");
  });

  test.each([
    ["an unknown shape", { ...valid, shape: "star" }],
    ["an unknown face", { ...valid, face: "angry" }],
    ["an unknown accessory", { ...valid, accessory: "hat" }],
    ["an extra field", { ...valid, color: "#6b6b66" }],
    ["an upper-case seed", { ...valid, seed: "5F2C1A" }],
    ["a short seed", { ...valid, seed: "5f2c1" }],
    ["a long seed", { ...valid, seed: "5f2c1a0" }],
    ["a numeric seed", { ...valid, seed: 123456 }],
    ["a missing seed", { shape: "round", face: "dots", accessory: "none" }],
    ["a null shape", { ...valid, shape: null }],
    ["a missing face", { seed: null, shape: "round", accessory: "none" }],
  ])("rejects %s", (_label, value) => {
    expect(AvatarConfigSchema.safeParse(value).success).toBe(false);
  });
});
