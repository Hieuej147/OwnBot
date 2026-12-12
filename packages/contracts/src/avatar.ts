import { z } from "zod";

/*
 * The avatar catalogue: every id bots.avatar may hold. The lists are APPEND-ONLY: never reorder
 * or remove an entry, or a stored avatar stops validating. Seeds draw from frozen pools (below),
 * not from these lists, so appending an id does not change the look a seed stands for. The golden
 * values in avatar.test.ts fail when either rule is broken.
 */

/** The v1 parts. Still valid when stored; the v2 renderer draws them as their v2 counterpart. */
export const AVATAR_V1_SHAPES = ["round", "soft", "hex", "pebble", "capsule", "clover"] as const;
export const AVATAR_V1_FACES = ["dots", "ovals", "wide", "sleepy"] as const;
export const AVATAR_V1_ACCESSORIES = ["none", "antenna", "sprout", "cap"] as const;

/** The v2 parts: what the studio offers and what new seeds draw from. */
export const AVATAR_V2_SHAPES = ["bun", "bean", "tuft", "petal", "gem", "loaf", "spark", "blob"] as const;
export const AVATAR_V2_FACES = ["bar", "bead", "block", "visor", "crescent", "slit"] as const;
/** `none` and `antenna` are v1 ids kept as they are; the rest are new. */
export const AVATAR_V2_ACCESSORIES = ["none", "antenna", "leaf", "halo", "ears"] as const;

/** Body shapes, append-only. */
export const AVATAR_SHAPES = [...AVATAR_V1_SHAPES, ...AVATAR_V2_SHAPES] as const;
/** Eye styles, append-only. */
export const AVATAR_FACES = [...AVATAR_V1_FACES, ...AVATAR_V2_FACES] as const;
/** Accessories, append-only. */
export const AVATAR_ACCESSORIES = [...AVATAR_V1_ACCESSORIES, "leaf", "halo", "ears"] as const;

export type AvatarShape = (typeof AVATAR_SHAPES)[number];
export type AvatarFace = (typeof AVATAR_FACES)[number];
export type AvatarAccessory = (typeof AVATAR_ACCESSORIES)[number];
export type AvatarShapeV1 = (typeof AVATAR_V1_SHAPES)[number];
export type AvatarFaceV1 = (typeof AVATAR_V1_FACES)[number];
export type AvatarAccessoryV1 = (typeof AVATAR_V1_ACCESSORIES)[number];
export type AvatarShapeV2 = (typeof AVATAR_V2_SHAPES)[number];
export type AvatarFaceV2 = (typeof AVATAR_V2_FACES)[number];
export type AvatarAccessoryV2 = (typeof AVATAR_V2_ACCESSORIES)[number];

export interface AvatarColor {
  name: string;
  /** #rrggbb, lower-case: what bots.color stores. */
  hex: string;
}

/** Avatar colours, append-only. The colour itself is stored in bots.color, not in the avatar. */
export const AVATAR_COLORS = [
  { name: "Coral", hex: "#e8604c" },
  { name: "Amber", hex: "#f2a33a" },
  { name: "Lemon", hex: "#e3cf45" },
  { name: "Green", hex: "#4fb173" },
  { name: "Teal", hex: "#3aa3c4" },
  { name: "Blue", hex: "#4c6fe0" },
  { name: "Violet", hex: "#8b5cf6" },
  { name: "Pink", hex: "#e46fa8" },
  { name: "Graphite", hex: "#6b6b66" },
] as const satisfies readonly AvatarColor[];

/** Colour of a new bot (Graphite); the bots.color column default. */
export const DEFAULT_BOT_COLOR = "#6b6b66";

const AVATAR_SEED = /^[0-9a-f]{6}$/;

/**
 * What bots.avatar stores: always the resolved parts, never only a seed. `seed` is the Shuffle
 * seed the parts came from, or null when the user picked them by hand.
 */
export const AvatarConfigSchema = z
  .object({
    seed: z.string().regex(AVATAR_SEED).nullable(),
    shape: z.enum(AVATAR_SHAPES),
    face: z.enum(AVATAR_FACES),
    accessory: z.enum(AVATAR_ACCESSORIES),
  })
  .strict();

export type AvatarConfig = z.infer<typeof AvatarConfigSchema>;

export interface SeededAvatar<Shape extends AvatarShape = AvatarShape, Face extends AvatarFace = AvatarFace, Accessory extends AvatarAccessory = AvatarAccessory> {
  shape: Shape;
  face: Face;
  accessory: Accessory;
  /** #rrggbb from AVATAR_COLORS. */
  color: string;
}

/** mulberry32: a small deterministic 32-bit PRNG returning floats in [0, 1). */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(list: readonly T[], random: () => number): T {
  return list[Math.floor(random() * list.length)]!;
}

function draw<Shape extends AvatarShape, Face extends AvatarFace, Accessory extends AvatarAccessory>(
  seed: string,
  pool: { shapes: readonly Shape[]; faces: readonly Face[]; accessories: readonly Accessory[] },
): SeededAvatar<Shape, Face, Accessory> {
  if (!AVATAR_SEED.test(seed)) throw new Error(`invalid avatar seed: ${seed}`);
  const random = mulberry32(Number.parseInt(seed, 16));
  return {
    shape: pick(pool.shapes, random),
    face: pick(pool.faces, random),
    accessory: pick(pool.accessories, random),
    color: pick(AVATAR_COLORS, random).hex,
  };
}

/**
 * The v1 parts and colour a 6-hex-char seed stands for. Frozen: it draws from the v1 lists
 * only, so a seed keeps its v1 meaning whatever is appended. Draw order: shape, face, accessory, colour.
 */
export function avatarFromSeed(seed: string): SeededAvatar<AvatarShapeV1, AvatarFaceV1, AvatarAccessoryV1> {
  return draw(seed, { shapes: AVATAR_V1_SHAPES, faces: AVATAR_V1_FACES, accessories: AVATAR_V1_ACCESSORIES });
}

/** The v2 parts and colour a seed stands for: Shuffle, new bots and bots without a stored avatar. Same draw order. */
export function avatarFromSeedV2(seed: string): SeededAvatar<AvatarShapeV2, AvatarFaceV2, AvatarAccessoryV2> {
  return draw(seed, { shapes: AVATAR_V2_SHAPES, faces: AVATAR_V2_FACES, accessories: AVATAR_V2_ACCESSORIES });
}

/** A bot's own seed: the first 6 hex chars of its uuid, lower-cased. */
export function seedFromBotId(id: string): string {
  return id.replaceAll("-", "").slice(0, 6).toLowerCase();
}

/**
 * The avatar to draw: the stored config, or, when bots.avatar is null, the v2 parts derived from
 * the bot id (seed = seedFromBotId). The colour always comes from bots.color.
 */
export function resolveAvatar(bot: { id: string; avatar: AvatarConfig | null }): AvatarConfig {
  if (bot.avatar) return bot.avatar;
  const seed = seedFromBotId(bot.id);
  const { shape, face, accessory } = avatarFromSeedV2(seed);
  return { seed, shape, face, accessory };
}
