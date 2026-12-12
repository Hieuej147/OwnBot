// Render legacy avatar IDs as their current equivalents without rewriting the stored avatar.
// Saving a change in the studio stores the current ID.
import type {
  AvatarAccessory,
  AvatarAccessoryV1,
  AvatarAccessoryV2,
  AvatarConfig,
  AvatarFace,
  AvatarFaceV1,
  AvatarFaceV2,
  AvatarShape,
  AvatarShapeV1,
  AvatarShapeV2,
} from "@ownbot/contracts";
import type { AvatarSpec } from "./engine";

export const V1_SHAPES: Readonly<Record<AvatarShapeV1, AvatarShapeV2>> = {
  round: "bun",
  soft: "loaf",
  hex: "gem",
  pebble: "blob",
  capsule: "bean",
  clover: "petal",
};

export const V1_FACES: Readonly<Record<AvatarFaceV1, AvatarFaceV2>> = {
  dots: "bead",
  ovals: "bar",
  wide: "block",
  sleepy: "crescent",
};

export const V1_ACCESSORIES: Readonly<Record<AvatarAccessoryV1, AvatarAccessoryV2>> = {
  none: "none",
  antenna: "antenna",
  sprout: "leaf",
  cap: "halo",
};

const isKey = <K extends string>(table: Readonly<Record<K, unknown>>, id: string): id is K => Object.hasOwn(table, id);

export const v2Shape = (id: AvatarShape): AvatarShapeV2 => (isKey(V1_SHAPES, id) ? V1_SHAPES[id] : id);
export const v2Face = (id: AvatarFace): AvatarFaceV2 => (isKey(V1_FACES, id) ? V1_FACES[id] : id);
export const v2Accessory = (id: AvatarAccessory): AvatarAccessoryV2 => (isKey(V1_ACCESSORIES, id) ? V1_ACCESSORIES[id] : id);

/** What the engine draws for a stored (or seed-derived) avatar: v1 ids become their v2 counterpart. */
export function avatarSpec(avatar: Pick<AvatarConfig, "shape" | "face" | "accessory">): AvatarSpec {
  return { shape: v2Shape(avatar.shape), face: v2Face(avatar.face), accessory: v2Accessory(avatar.accessory) };
}
