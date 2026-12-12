import { type ConnectionRow, type Db, listGrantedConnections } from "@ownbot/db";
import { type ComposioClient, type ComposioSettings, type ComposioDroppedTool, ComposioRequestError, createComposioConnector, createMcpToolCache } from "@ownbot/adapters";
import { logEvent } from "../../logging/logger.ts";
import type { ServerLogEvent } from "../../logging/types.ts";
import { mcpSchemaCompiles } from "../mcp-arguments.ts";
import { type ConnectorTools, createConnectorToolSource } from "./source.ts";

export type ComposioOperation = Extract<ServerLogEvent, { event: "composio.request_failed" }>["operation"];

/**
 * One line for a request to Composio that failed: what the operator needs (status, Composio's code,
 * slug and short message, already scrubbed by the adapter), never the key, a URL, args or results.
 */
export function logComposioFailure(failure: { operation: ComposioOperation; toolkit: string | null; connectionId?: string; error: unknown }): void {
  const { error } = failure;
  const detail = error instanceof ComposioRequestError ? error.detail : { errorName: error instanceof Error ? error.name : typeof error };
  logEvent({
    event: "composio.request_failed",
    operation: failure.operation,
    toolkit: failure.toolkit,
    ...(failure.connectionId ? { connectionId: failure.connectionId } : {}),
    failure: error instanceof ComposioRequestError ? error.failure : "invalid_response",
    ...detail,
  });
}

/** Connections whose listing was already reported as cut, by connection and revision, for this process. */
const reportedToolLimits = new Set<string>();

/**
 * One line per tool a listing leaves out. A cut listing (tool_limit, no tool) says the same on every
 * listing, which happens each run and each "List tools": it is logged once per connection and revision.
 */
function logComposioDropped({ connectionId, revision, tool, reason }: ComposioDroppedTool): void {
  if (reason === "tool_limit" && tool === null) {
    const key = `${connectionId}:${revision}`;
    if (reportedToolLimits.has(key)) return;
    reportedToolLimits.add(key);
  }
  logEvent({ event: "composio.tool_dropped", connectionId, tool, reason });
}

export function createComposioToolListing(options: { settings: ComposioSettings; client: ComposioClient }) {
  return async (connection: ConnectionRow, userId: string, signal: AbortSignal) => {
    if (!connection.externalAccountId) throw new ComposioRequestError("not_found");
    let failed: unknown;
    const connector = createComposioConnector({
      client: options.client, apiKey: options.settings.apiKey, toolkits: options.settings.toolkits,
      connections: { list: async () => [{ id: connection.id, toolkit: connection.app, revision: connection.revision, connectedAccountId: connection.externalAccountId!, allowedTools: null }] },
      acceptsInputSchema: mcpSchemaCompiles,
      redeem: () => { throw new Error("discovery holds no permit"); },
      // Rethrown as it is: the service logs it once, as the "tools" operation.
      onRequestFailed: ({ error }) => { failed = error; },
      onToolDropped: logComposioDropped,
    });
    const tools = await connector.discoverTools({ userId, botId: "", signal });
    if (failed !== undefined) throw failed instanceof ComposioRequestError ? failed : new ComposioRequestError("unavailable");
    return { tools: tools.map((tool) => ({ name: tool.name, slug: tool.route!.toolName, readOnly: tool.readOnly === true })) };
  };
}

/**
 * Composio as a connector provider: rules on `composioToolkits` match the toolkit, and the
 * target names the connection's id and revision, so a revoke or another account refuses an approval. Its
 * long slugs get shortened names, so an approval also carries the slug.
 */
export function createComposioTools(options: {
  db: Db;
  settings: Pick<ComposioSettings, "apiKey" | "toolkits">;
  client: Pick<ComposioClient, "listTools" | "executeTool">;
}): ConnectorTools {
  const cache = createMcpToolCache();
  return createConnectorToolSource({
    id: "composio",
    provider: (redeem) =>
      createComposioConnector({
        client: options.client,
        apiKey: options.settings.apiKey,
        toolkits: options.settings.toolkits,
        // The generic connection's app and external account are Composio's toolkit and connected account.
        connections: { list: async (scope) => (await listGrantedConnections(options.db, { ...scope, connectorId: "composio" })).map(({ app, externalAccountId, ...granted }) => ({ ...granted, toolkit: app, connectedAccountId: externalAccountId })) },
        cache,
        acceptsInputSchema: mcpSchemaCompiles,
        redeem,
        onRequestFailed: ({ operation, connectionId, toolkit, error }) => logComposioFailure({ operation, toolkit, connectionId, error }),
        onToolDropped: logComposioDropped,
      }),
    policyScope: (composioToolkit) => ({ composioToolkit }),
    target: (route) => ({
      composioToolkit: route.catalogGroup!,
      composioTool: route.toolName,
      connectionId: route.resourceId!,
      connectionRevision: String(route.resourceRevision),
    }),
    shortensNames: true,
  });
}
