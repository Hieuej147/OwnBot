import { useAuiState } from "@assistant-ui/react";
import { A2UI_PART_NAME, placedVisualIds } from "@ownbot/contracts";
import { ToolRenderBoundary } from "./tool-boundary";
import { A2uiSurfacePart } from "./a2ui-surface";

type ThreadMessages = readonly { role: string; content: readonly ({ type: string; text?: string; name?: string; data?: unknown })[] }[];

const surfaceIdOf = (data: unknown) =>
  data !== null && typeof data === "object" && "surfaceId" in data && typeof data.surfaceId === "string" ? data.surfaceId.toLowerCase() : undefined;

/** Whether a bot's answer in this thread places the visual at a marker, so it does not also show where its tool ran. */
export function isPlacedVisual(messages: ThreadMessages, data: unknown): boolean {
  const surfaceId = surfaceIdOf(data);
  return !!surfaceId && messages.some(({ role, content }) => role === "assistant" && content.some((part) =>
    part.type === "text" && !!part.text?.includes("[[visual:") && placedVisualIds(part.text).includes(surfaceId)));
}

function placedSurface(messages: ThreadMessages, surfaceId: string): unknown {
  for (const { role, content } of messages) {
    if (role !== "assistant") continue;
    for (const part of content) if (part.type === "data" && part.name === A2UI_PART_NAME && surfaceIdOf(part.data) === surfaceId) return part.data;
  }
  return undefined;
}

/** A visual the bot placed in its answer. A marker for a visual this thread does not hold shows nothing. */
export function PlacedVisual({ surfaceId }: { surfaceId: string }) {
  const data = useAuiState((state) => placedSurface(state.thread.messages, surfaceId));
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  return data === undefined ? null : <ToolRenderBoundary key={surfaceId} name="Visual"><A2uiSurfacePart data={data} threadId={threadId} /></ToolRenderBoundary>;
}
