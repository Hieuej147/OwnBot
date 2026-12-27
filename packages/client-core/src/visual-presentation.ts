import { placedVisualIds } from "@ownbot/contracts";

export const visualWidths = { normal: 672, wide: 896, full: undefined } as const;
export const htmlVisualHeight = 320;

const templateHeights: Record<string, number> = {
  comparison: 176, chart: 300, stats: 144, itinerary: 192, flow: 220, ImageGallery: 240,
};

export function visualPlaceholderHeight(template?: string, html = false) {
  return html ? htmlVisualHeight : templateHeights[template ?? ""] ?? 144;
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
