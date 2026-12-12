import { AVATAR_COLORS, DEFAULT_BOT_COLOR } from "@ownbot/contracts";

export interface BotColor {
  name: string;
  /** #rrggbb: what the server stores in bots.color. */
  value: string;
}

/**
 * The colours a bot can have, from the avatar catalogue (@ownbot/contracts). The server accepts
 * any #rrggbb, so existing bots keep colours outside the palette. The first is the server's default
 * (Graphite); the rest keep the catalogue order.
 */
export const BOT_COLORS: readonly BotColor[] = [
  ...AVATAR_COLORS.filter((color) => color.hex === DEFAULT_BOT_COLOR),
  ...AVATAR_COLORS.filter((color) => color.hex !== DEFAULT_BOT_COLOR),
].map((color) => ({ name: color.name, value: color.hex }));
