import { describe, expect, test } from "vitest";
import { AVATAR_V2_ACCESSORIES, AVATAR_V2_FACES, AVATAR_V2_SHAPES, avatarFromSeedV2 } from "@ownbot/contracts";
import {
  AVATAR_ACCESSORY_LABELS,
  AVATAR_FACE_LABELS,
  AVATAR_SHAPE_LABELS,
  appearanceFromSeed,
  avatarPalette,
  customAvatar,
  greyed,
  randomAvatarSeed,
} from "./avatar";

describe("avatarPalette", () => {
  test("mixes the colour 42% towards white and 34% towards black", () => {
    expect(avatarPalette("#6b6b66")).toEqual({ color: "#6b6b66", light: "#a9a9a6", dark: "#474743", ink: "#ffffff" });
    expect(avatarPalette("#4c6fe0")).toMatchObject({ light: "#97abed", dark: "#324994" });
    expect(avatarPalette("#000000")).toMatchObject({ light: "#6b6b6b", dark: "#000000" });
    expect(avatarPalette("#ffffff")).toMatchObject({ light: "#ffffff", dark: "#a8a8a8" });
  });

  test("uses near-black eyes on light colours and white eyes on dark ones", () => {
    expect(avatarPalette("#e3cf45").ink).toBe("#1b1b1b");
    expect(avatarPalette("#f2a33a").ink).toBe("#1b1b1b");
    expect(avatarPalette("#4c6fe0").ink).toBe("#ffffff");
    expect(avatarPalette("#6b6b66").ink).toBe("#ffffff");
  });

  test("lower-cases a valid colour", () => {
    expect(avatarPalette("#E3CF45").color).toBe("#e3cf45");
  });

  test("replaces anything that is not #rrggbb with the Graphite default", () => {
    for (const bad of ["", "red", "#fff", "url(javascript:alert(1))", "#ff8800;x"]) {
      expect(avatarPalette(bad).color).toBe("#6b6b66");
      expect(avatarPalette(bad).light).toBe("#a9a9a6");
    }
  });
});

describe("greyed", () => {
  test("moves a colour towards the grey of its own brightness", () => {
    expect(greyed("#4c6fe0", 0)).toBe("#4c6fe0");
    // brightness of #4c6fe0 = 0.299*76 + 0.587*111 + 0.114*224 = 113.42
    expect(greyed("#4c6fe0", 1)).toBe("#717171");
    expect(greyed("#4c6fe0", 0.5)).toBe("#5f70a9");
    expect(greyed("#6b6b66", 1)).toBe("#6a6a6a");
  });

  test("the palette of a greyed colour is the greyed palette (mixing is linear)", () => {
    for (const hex of ["#e8604c", "#e3cf45", "#4c6fe0"]) {
      const amount = 0.55;
      const fromGreyed = avatarPalette(greyed(hex, amount));
      const palette = avatarPalette(hex);
      for (const key of ["light", "dark"] as const) {
        const a = Number.parseInt(fromGreyed[key].slice(1), 16);
        const b = Number.parseInt(greyed(palette[key], amount).slice(1), 16);
        for (const shift of [16, 8, 0]) expect(Math.abs(((a >> shift) & 255) - ((b >> shift) & 255))).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe("labels", () => {
  test("every v2 part the studio offers has a label", () => {
    expect(Object.keys(AVATAR_SHAPE_LABELS)).toEqual([...AVATAR_V2_SHAPES]);
    expect(Object.keys(AVATAR_FACE_LABELS)).toEqual([...AVATAR_V2_FACES]);
    expect(Object.keys(AVATAR_ACCESSORY_LABELS)).toEqual([...AVATAR_V2_ACCESSORIES]);
  });
});

describe("randomAvatarSeed", () => {
  test("is 6 lower-case hex characters that avatarFromSeedV2 accepts", () => {
    for (let i = 0; i < 200; i++) {
      const seed = randomAvatarSeed();
      expect(seed).toMatch(/^[0-9a-f]{6}$/);
      expect(() => avatarFromSeedV2(seed)).not.toThrow();
    }
  });

  test("varies between calls", () => {
    expect(new Set(Array.from({ length: 50 }, randomAvatarSeed)).size).toBeGreaterThan(40);
  });
});

describe("appearanceFromSeed", () => {
  test("is the colour and v2 parts of the seed, with the seed kept (golden v2 seed 5f2c1a)", () => {
    expect(appearanceFromSeed("5f2c1a")).toEqual({
      color: "#e8604c",
      avatar: { seed: "5f2c1a", shape: "blob", face: "block", accessory: "halo" },
    });
  });
});

describe("customAvatar", () => {
  const seeded = { seed: "5f2c1a", shape: "blob", face: "block", accessory: "halo" } as const;

  test("changes one part, keeps the others and drops the seed", () => {
    expect(customAvatar(seeded, { face: "visor" })).toEqual({ seed: null, shape: "blob", face: "visor", accessory: "halo" });
    expect(customAvatar(seeded, { accessory: "none" })).toEqual({ seed: null, shape: "blob", face: "block", accessory: "none" });
  });

  test("picking the part it already has still makes it custom", () => {
    expect(customAvatar(seeded, { shape: "blob" }).seed).toBeNull();
  });

  test("saves the parts of a stored v1 avatar as the v2 parts they are drawn as", () => {
    const v1 = { seed: "5f2c1a", shape: "clover", face: "ovals", accessory: "sprout" } as const;
    expect(customAvatar(v1, { face: "slit" })).toEqual({ seed: null, shape: "petal", face: "slit", accessory: "leaf" });
    expect(customAvatar({ seed: null, shape: "capsule", face: "wide", accessory: "cap" }, { shape: "gem" })).toEqual({
      seed: null,
      shape: "gem",
      face: "block",
      accessory: "halo",
    });
  });
});
