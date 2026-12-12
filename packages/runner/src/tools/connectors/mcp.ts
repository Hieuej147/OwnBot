import type { McpServerTest } from "@ownbot/contracts";
import { type Db, listGrantedMcpServers, recordSecretUse } from "@ownbot/db";
import { type McpConnectorOptions, type McpServerConfig, type McpSettings, createMcpConnector, createMcpToolCache } from "@ownbot/adapters";
import { logEvent } from "../../logging/logger.ts";
import { mcpSchemaCompiles } from "../mcp-arguments.ts";
import { type ConnectorTools, createConnectorToolSource } from "./source.ts";

/** Lists one server for its owner, whatever bots may use it. */
export type McpConnectionTest = (
  scope: { userId: string; signal: AbortSignal; onSecretSent(): void },
  server: McpServerConfig,
) => Promise<McpServerTest>;

/**
 * "Test connection": the path a run's discovery takes (origin check, guarded dial,
 * secret on the request path, redaction), never from the cache, since it alone reports dropped tools.
 */
type McpCredentials = Pick<McpConnectorOptions, "secrets" | "loadMemberCredential">;

function trackMcpSecrets({ db, secrets }: { db?: Db; secrets: McpCredentials["secrets"] }) {
  if (!db) return secrets;
  return { ...secrets, async load(scope: Parameters<typeof secrets.load>[0]) {
    const value = await secrets.load(scope);
    await recordSecretUse(db, scope);
    return value;
  } };
}

export function createMcpConnectionTest(options: { db?: Db; settings: McpSettings } & McpCredentials): McpConnectionTest {
  return async ({ userId, signal, onSecretSent }, server) => {
    let failure: McpServerTest["failure"] = null;
    const dropped: McpServerTest["dropped"] = [];
    const connector = createMcpConnector({
      settings: options.settings,
      servers: { listServers: async () => [server] },
      secrets: trackMcpSecrets(options),
      loadMemberCredential: options.loadMemberCredential,
      onSecretSent,
      acceptsInputSchema: mcpSchemaCompiles,
      redeem: () => {
        throw new Error("mcp discovery holds no permit");
      },
      // The person sees that it failed; the server log says why.
      onDiscoveryFailure: (reported) => {
        failure = reported.failure;
        logEvent({ event: "mcp.discovery_failed", serverId: reported.serverId, failure: reported.failure });
      },
      onToolDropped: ({ serverId, tool, reason }) => {
        dropped.push({ tool, reason });
        logEvent({ event: "mcp.tool_dropped", serverId, tool, reason });
      },
    });
    // No bot: the source above names the one server, and only it reads the bot id.
    const tools = await connector.discoverTools({ userId, botId: "", signal });
    return {
      failure,
      tools: tools.map((tool) => ({ name: tool.route!.toolName, description: tool.description, readOnly: tool.readOnly === true })),
      dropped,
    };
  };
}

/**
 * MCP as a connector provider: rules on `servers` match the server's slug, and the
 * target names the server's id and revision, since one deleted and created again under its slug starts
 * over at the same revision.
 */
export function createMcpTools(options: { db: Db; settings: McpSettings } & McpCredentials) {
  const cache = createMcpToolCache();
  return ({ restricted, ...scope }: Parameters<ConnectorTools>[0] & { restricted?: boolean }) => createConnectorToolSource({
    id: "mcp",
    provider: (redeem) =>
      createMcpConnector({
        settings: options.settings,
        servers: { listServers: (actor) => listGrantedMcpServers(options.db, { ...actor, restricted }) },
        secrets: trackMcpSecrets(options),
        loadMemberCredential: options.loadMemberCredential,
        cache,
        acceptsInputSchema: mcpSchemaCompiles,
        redeem,
        onDiscoveryFailure: ({ serverId, failure }) => logEvent({ event: "mcp.discovery_failed", serverId, failure }),
        onToolDropped: ({ serverId, tool, reason }) => logEvent({ event: "mcp.tool_dropped", serverId, tool, reason }),
      }),
    policyScope: (server) => ({ server }),
    target: (route) => ({
      server: route.catalogGroup!, serverId: route.resourceId!, serverRevision: String(route.resourceRevision),
      ...(route.credentialRevision ? { credentialRevision: route.credentialRevision } : {}),
    }),
    shortensNames: false,
  })(scope);
}
