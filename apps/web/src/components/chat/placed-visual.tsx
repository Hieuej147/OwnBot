import { useAuiState } from "@assistant-ui/react";
import { A2UI_PART_NAME } from "@ownbot/contracts";
import { visualMarkerPositions, type VisualMessages } from "@ownbot/client-core";
import { createContext, useContext } from "react";
import { ToolRenderBoundary } from "./tool-boundary";
import { A2uiSurfacePart } from "./a2ui-surface";

export const VisualTextPartIndex = createContext(-1);

const surfaceIdOf = (data: unknown) =>
  data !== null && typeof data === "object" && "surfaceId" in data && typeof data.surfaceId === "string" ? data.surfaceId.toLowerCase() : undefined;

/** Whether a bot's answer in this thread places the visual at a marker, so it does not also show where its tool ran. */
export function isPlacedVisual(messages: VisualMessages, data: unknown): boolean {
  const surfaceId = surfaceIdOf(data);
  return !!surfaceId && visualMarkerPositions(messages).has(surfaceId);
}

function placedSurface(messages: VisualMessages, surfaceId: string): unknown {
  for (const { role, content } of messages) {
    if (role !== "assistant") continue;
    for (const part of content) if (part.type === "data" && part.name === A2UI_PART_NAME && surfaceIdOf(part.data) === surfaceId) return part.data;
  }
  return undefined;
}

/** A visual the bot placed in its answer. A marker for a visual this thread does not hold shows nothing. */
export function PlacedVisual({ surfaceId }: { surfaceId: string }) {
  const index = useContext(VisualTextPartIndex);
  const data = useAuiState((state) => {
    const marker = visualMarkerPositions(state.thread.messages).get(surfaceId);
    return marker?.messageId === state.message.id && marker.index === index
      ? placedSurface(state.thread.messages, surfaceId) : undefined;
  });
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  return data === undefined ? null : <ToolRenderBoundary key={surfaceId} name="Visual"><A2uiSurfacePart data={data} threadId={threadId} /></ToolRenderBoundary>;
}
