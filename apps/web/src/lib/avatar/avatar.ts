import {
  DEFAULT_BOT_COLOR,
  avatarFromSeedV2,
  type AvatarAccessoryV2,
  type AvatarConfig,
  type AvatarFaceV2,
  type AvatarShapeV2,
} from "@ownbot/contracts";
import type { AvatarSpec } from "./engine/engine";
import { avatarSpec } from "./engine/parts";

/** Same default as the bots.color column (packages/db/src/schema.ts): Graphite #6b6b66. */
const DEFAULT_AVATAR_COLOR = DEFAULT_BOT_COLOR;

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
type Rgb = readonly [number, number, number];

function toRgb(hex: string): Rgb {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function toHex(rgb: Rgb): string {
  return `#${rgb.map((part) => Math.max(0, Math.min(255, Math.round(part))).toString(16).padStart(2, "0")).join("")}`;
}

/** Moves `hex` towards `target` by `amount` (0 = unchanged, 1 = target). */
function mix(hex: string, target: Rgb, amount: number): string {
  const [red, green, blue] = toRgb(hex);
  return toHex([
    red + (target[0] - red) * amount,
    green + (target[1] - green) * amount,
    blue + (target[2] - blue) * amount,
  ]);
}

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];

/** The colours an avatar is painted with, all derived from the bot's colour. */
export interface AvatarPalette {
  /** The bot's colour (#rrggbb, lower-case); an invalid bots.color falls back to the default. */
  color: string;
  /** Highlight end of the body gradient. */
  light: string;
  /** Shadow end of the gradient; also the accessories and effects drawn in a darker tone. */
  dark: string;
  /** The eye colour that reads on the body: near-black on light colours, white on dark ones. */
  ink: string;
}

export function avatarPalette(color: string): AvatarPalette {
  const base = HEX_COLOR.test(color) ? color.toLowerCase() : DEFAULT_AVATAR_COLOR;
  const [red, green, blue] = toRgb(base);
  const brightness = (0.299 * red + 0.587 * green + 0.114 * blue) / 255;
  return {
    color: base,
    light: mix(base, WHITE, 0.42),
    dark: mix(base, BLACK, 0.34),
    ink: brightness > 0.5 ? "#1b1b1b" : "#ffffff",
  };
}

/**
 * Moves a #rrggbb colour towards its own grey (same brightness) by `amount`: failed, rate-limited and
 * sleeping avatars are greyed, never turned red. Mixing is linear, so the palette of a greyed colour
 * is the greyed palette.
 */
export function greyed(hex: string, amount: number): string {
  const [red, green, blue] = toRgb(hex);
  const grey = 0.299 * red + 0.587 * green + 0.114 * blue;
  return mix(hex, [grey, grey, grey], amount);
}

/** Names of the v2 parts the studio offers (lib/avatar-engine draws them). */
export const AVATAR_SHAPE_LABELS: Readonly<Record<AvatarShapeV2, string>> = {
  bun: "Bun",
  bean: "Bean",
  tuft: "Tuft",
  petal: "Petal",
  gem: "Gem",
  loaf: "Loaf",
  spark: "Spark",
  blob: "Blob",
};

export const AVATAR_FACE_LABELS: Readonly<Record<AvatarFaceV2, string>> = {
  bar: "Bars",
  bead: "Beads",
  block: "Blocks",
  visor: "Visor",
  crescent: "Crescents",
  slit: "Slits",
};

export const AVATAR_ACCESSORY_LABELS: Readonly<Record<AvatarAccessoryV2, string>> = {
  none: "None",
  antenna: "Antenna",
  leaf: "Leaf",
  halo: "Halo",
  ears: "Ears",
};

/** A new Shuffle seed: 6 lower-case hex characters from the browser's CSPRNG. */
export function randomAvatarSeed(): string {
  const [value] = crypto.getRandomValues(new Uint32Array(1));
  return (value! & 0xffffff).toString(16).padStart(6, "0");
}

/** What a PATCH /api/bots/:id changes about the look; the colour is separate from the avatar parts. */
export interface AppearancePatch {
  color?: string;
  avatar?: AvatarConfig;
}

/** The colour and avatar a seed stands for, as one patch (Shuffle, and the look of a new bot). */
export function appearanceFromSeed(seed: string): Required<AppearancePatch> {
  const { color, shape, face, accessory } = avatarFromSeedV2(seed);
  return { color, avatar: { seed, shape, face, accessory } };
}

/**
 * Changes one part by hand: the avatar stops being "seeded" (seed null → "Custom avatar"). Parts
 * stored with v1 ids are saved as the v2 parts they are drawn as.
 */
export function customAvatar(current: AvatarConfig, change: Partial<AvatarSpec>): AvatarConfig {
  return { seed: null, ...avatarSpec(current), ...change };
}
