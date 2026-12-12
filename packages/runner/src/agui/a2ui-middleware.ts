import { A2UIMiddleware, A2UI_OPERATIONS_KEY, A2UI_SCHEMA_CONTEXT_DESCRIPTION, tryParseA2UIOperations,
  type A2UIInlineCatalogSchema } from "@ag-ui/a2ui-middleware";
import { AbstractAgent } from "@ag-ui/client";
import { EventType, type ActivitySnapshotEvent, type BaseEvent } from "@ag-ui/core";
import { providerMcpToolSchema } from "@ownbot/adapters";
import { A2UI_ACTIVITY, A2UI_CATALOG, A2UI_MAX_BYTES, a2uiCompositionCatalog } from "@ownbot/contracts";
import { filter, lastValueFrom, of, toArray } from "rxjs";

// This adapter supplies only an admitted tool result. The middleware has no transport or host tools.
const middleware = new A2UIMiddleware({ injectA2UITool: false, a2uiToolNames: [], a2uiGenerationToolNames: [] });

const catalog = {
  catalogId: A2UI_CATALOG,
  protocolVersion: "0.9",
  components: Object.fromEntries(Object.entries(a2uiCompositionCatalog).map(([name, { wire }]) =>
    [name, providerMcpToolSchema(wire)])),
} satisfies A2UIInlineCatalogSchema;

export const remoteA2uiCatalog = {
  a2uiClientCapabilities: { supportedCatalogIds: [catalog.catalogId] },
  context: [
    { description: A2UI_SCHEMA_CONTEXT_DESCRIPTION, value: JSON.stringify(catalog) },
    { description: "Supported A2UI catalogs", value: `- ${catalog.catalogId}` },
  ],
};

class ToolResultSource extends AbstractAgent {
  constructor(private readonly result: BaseEvent) {
    super();
  }
  run() { return of(this.result); }
}

export function remoteA2uiToolResult(frame: BaseEvent) {
  if (frame.type !== EventType.TOOL_CALL_RESULT || !("content" in frame) || typeof frame.content !== "string") return null;
  if (!frame.content.includes(A2UI_OPERATIONS_KEY)) return null;
  if (Buffer.byteLength(frame.content) > A2UI_MAX_BYTES || !tryParseA2UIOperations(frame.content)) return null;
  return async (ids: { threadId: string; runId: string }) => {
    // The middleware resolves the CommonJS declaration of the same pinned client.
    const source = new ToolResultSource(frame) as unknown as Parameters<A2UIMiddleware["run"]>[1];
    return lastValueFrom(middleware.run({ ...ids, messages: [], tools: [], context: [], forwardedProps: {} }, source).pipe(
      filter((event): event is ActivitySnapshotEvent => event.type === EventType.ACTIVITY_SNAPSHOT &&
        "activityType" in event && event.activityType === A2UI_ACTIVITY),
      toArray(),
    )).catch(() => null);
  };
}
