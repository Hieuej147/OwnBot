import { placedVisualIds } from "@ownbot/contracts";

export const visualWidths = { normal: 672, wide: 896, full: undefined } as const;
export const htmlVisualHeight = 320;

const templateHeights: Record<string, number> = {
  comparison: 176, chart: 300, stats: 144, itinerary: 192, flow: 220, ImageGallery: 240,
  RadioCards: 220, Accordion: 186, Carousel: 220, Timeline: 192, ProgressRing: 160, Table: 176, Model3D: 288,
};

export function visualPlaceholderHeight(template?: string, html = false) {
  return html ? htmlVisualHeight : templateHeights[template ?? ""] ?? 144;
}

export const avatarSizes = { sm: 32, md: 44, lg: 64 } as const;
export const ringSizes = { sm: 64, md: 96, lg: 144 } as const;
export const ratingMarks = { star: "★", heart: "♥", circle: "●", thumb: "👍" } as const;

export function avatarInitials(name: string) {
  return name.split(/\s+/u, 2).map((word) => Array.from(word)[0]).join("").toLocaleUpperCase();
}

export function countdownText(remainingMs: number, format: "dhms" | "hms" | "compact", finishedText = "Finished") {
  if (remainingMs <= 0) return finishedText;
  const seconds = Math.ceil(remainingMs / 1000);
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const rest = seconds % 60;
  if (format === "compact") return days ? `${days}d ${hours % 24}h` : hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${rest}s` : `${rest}s`;
  const time = [format === "hms" ? hours : hours % 24, minutes, rest].map((value) => String(value).padStart(2, "0")).join(":");
  return format === "dhms" ? `${days}d ${time}` : time;
}

export function watchCountdown(end: number, tick: (now: number) => void) {
  tick(Date.now());
  if (end <= Date.now()) return;
  const timer = setInterval(() => {
    const time = Date.now();
    tick(time);
    if (time >= end) clearInterval(timer);
  }, 1000);
  return () => clearInterval(timer);
}

export function visualPage(length: number, selected: number, pageSize?: number) {
  const size = pageSize ?? Math.max(length, 1);
  const total = Math.max(1, Math.ceil(length / size));
  const page = Math.min(selected, total - 1);
  return { page, total, start: page * size, end: (page + 1) * size };
}

export function textOnHex(hex: string) {
  const [red, green, blue] = [1, 3, 5].map((offset) => {
    const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue! > 0.179 ? "#000000" : "#ffffff";
}

export type VisualMessages = readonly {
  id: string;
  role: string;
  content: readonly { type: string; text?: string; name?: string; data?: unknown }[];
}[];

type MarkerPosition = { messageId: string; index: number };
const markerCache = new WeakMap<VisualMessages, ReadonlyMap<string, MarkerPosition>>();

export function visualMarkerPositions(messages: VisualMessages): ReadonlyMap<string, MarkerPosition> {
  const cached = markerCache.get(messages);
  if (cached) return cached;
  const positions = new Map<string, MarkerPosition>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const [index, part] of message.content.entries()) {
      if (part.type !== "text" || !part.text?.includes("[[")) continue;
      for (const id of placedVisualIds(part.text)) {
        if (!positions.has(id)) positions.set(id, { messageId: message.id, index });
      }
    }
  }
  markerCache.set(messages, positions);
  return positions;
}
