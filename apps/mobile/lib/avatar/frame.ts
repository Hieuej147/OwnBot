import { DEFAULT_BOT_COLOR, type AvatarAccessoryV2 } from "@ownbot/contracts";
import { ACCESSORIES, ACCESSORY_SINK } from "./faces";
import { bodyShape, UP } from "./shapes";

export const ownBotAvatar = {
  name: "OwnBot", color: "#487965", avatar: { seed: null, shape: "bun", face: "bar", accessory: "leaf" },
} as const;

export const avatarViewBox = "-50 -56 100 100";
export const avatarRadius = 30;
export const avatarHighlight = {
  cx: -0.4, cy: -0.52, rx: 0.3, ry: 0.15, fill: "#ffffff", opacity: 0.24, transform: "rotate(-28 -0.4 -0.52)",
};
export const avatarShadow = { cy: avatarRadius * 1.12, rx: avatarRadius * 0.72, ry: avatarRadius * 0.11, opacity: 0.15 };

export function avatarPalette(color: string | undefined) {
  const body = color && /^#[0-9a-f]{6}$/i.test(color) ? color : DEFAULT_BOT_COLOR;
  const rgb = [1, 3, 5].map((index) => Number.parseInt(body.slice(index, index + 2), 16));
  const brightness = rgb[0]! * 0.299 + rgb[1]! * 0.587 + rgb[2]! * 0.114;
  return {
    body, ink: brightness > 127.5 ? "#1b1b1b" : "#ffffff",
    accessory: `#${rgb.map((part) => Math.round(part * 0.66).toString(16).padStart(2, "0")).join("")}`,
  };
}

export function avatarAccessories(body: ReturnType<typeof bodyShape>, accessory: AvatarAccessoryV2) {
  return ACCESSORIES[accessory].map((part) => {
    const reach = body.radius(part.at) - ACCESSORY_SINK;
    const angle = (part.at - UP) * 180 / Math.PI;
    return { ...part, transform: `translate(${Math.cos(part.at) * reach} ${Math.sin(part.at) * reach}) rotate(${angle})` };
  });
}
