import { AVATAR_COLORS, DEFAULT_BOT_COLOR, avatarFromSeedV2, type AvatarAccessoryV2, type AvatarConfig, type AvatarFaceV2, type AvatarShapeV2 } from "@ownbot/contracts";
import { avatarSpec } from "./parts";

export interface Look { color: string; avatar: AvatarConfig }

/** `seed` is 6 lower-case hex characters. */
export function lookFromSeed(seed: string): Look {
  const { color, shape, face, accessory } = avatarFromSeedV2(seed);
  return { color, avatar: { seed, shape, face, accessory } };
}

/** A part changed by hand: the look no longer comes from its seed. */
export function withPart(avatar: AvatarConfig, change: Partial<Pick<AvatarConfig, "shape" | "face" | "accessory">>): AvatarConfig {
  return { seed: null, ...avatarSpec(avatar), ...change };
}

export const shapeNames: Readonly<Record<AvatarShapeV2, string>> = {
  bun: "Bun", bean: "Bean", tuft: "Tuft", petal: "Petal", gem: "Gem", loaf: "Loaf", spark: "Spark", blob: "Blob",
};
export const faceNames: Readonly<Record<AvatarFaceV2, string>> = {
  bar: "Bars", bead: "Beads", block: "Blocks", visor: "Visor", crescent: "Crescents", slit: "Slits",
};
export const accessoryNames: Readonly<Record<AvatarAccessoryV2, string>> = {
  none: "None", antenna: "Antenna", leaf: "Leaf", halo: "Halo", ears: "Ears",
};

/** The catalog's colors, default first. A bot can also keep a color from outside the catalog. */
export function colorChoices(current: string) {
  const all = [...AVATAR_COLORS].sort((left, right) => Number(right.hex === DEFAULT_BOT_COLOR) - Number(left.hex === DEFAULT_BOT_COLOR))
    .map(({ name, hex }) => ({ name, hex: hex as string }));
  return all.some(({ hex }) => hex === current.toLowerCase()) ? all : [...all, { name: "Current color", hex: current.toLowerCase() }];
}
