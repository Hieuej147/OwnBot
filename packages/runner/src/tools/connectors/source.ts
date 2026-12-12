import type { ActionPermit, ConnectorProvider, ConnectorRoute, ConnectorTool } from "@ownbot/adapter-kit";
import type { AuditTarget } from "@ownbot/contracts";
import { logEvent } from "../../logging/logger.ts";
import { mcpInputSchema } from "../mcp-arguments.ts";
import { type ConnectorToolInfo, type RegisteredTool, ToolCallError, type ToolCallContext, type ToolContext, ToolRefusedError, type ToolRegistry } from "../types.ts";

/** One bot's connector tools (every provider), as they are now. */
export type ConnectorTools = (scope: { userId: string; botId: string; signal: AbortSignal }) => Promise<ToolRegistry>;

/**
 * One connector provider, as the server plugs it in: only what differs between
 * providers. Everything else (schema check, intent, effect ledger, refusals, isolation) is shared by
 * `createConnectorToolSource`, so a new provider cannot get it wrong.
 */
export interface ConnectorSpec {
  /** The provider's id, as in its routes ("mcp", "composio"). */
  id: string;
  /** Its ConnectorProvider, given the gateway's redeem: listing passes one that refuses, since nothing runs. */
  provider(redeem: ToolContext["redeem"]): ConnectorProvider;
  /** The source a tool comes from (its route's catalogGroup) and what policy rules match it on. */
  policyScope(group: string): ConnectorToolInfo["policyScope"];
  /** The audit target of a call: it must name the provider's resource and revision, so an approval is about them. */
  target(route: ConnectorRoute): AuditTarget;
  /** The provider may shorten tool names (ConnectorToolInfo.shortensNames). */
  shortensNames: boolean;
}

/**
 * A provider's tools by bot. A remote's word sets the intent but relaxes nothing: a read-only hint only
 * changes what rules on `intents` see, and every call is recorded in the effect ledger.
 */
export function createConnectorToolSource(spec: ConnectorSpec): ConnectorTools {
  const registered = (tool: ConnectorTool, scope: { userId: string; botId: string }): RegisteredTool => {
    const route = tool.route!;
    const group = route.catalogGroup!;
    return Object.freeze({
      name: tool.name,
      description: tool.description,
      inputSchema: mcpInputSchema(tool.inputSchema),
      jsonSchema: tool.inputSchema,
      intent: tool.readOnly === true ? "read" : "write",
      recordsEffect: true,
      connector: { provider: spec.id, group, remoteName: route.toolName, shortensNames: spec.shortensNames, policyScope: spec.policyScope(group) },
      describe: () => spec.target(route),
      async execute(args: unknown, permit: ActionPermit, context: ToolCallContext) {
        const result = await spec
          .provider(context.redeem)
          .execute({ tool: tool.name, args: args as Record<string, unknown>, route }, permit, { ...scope, signal: context.signal });
        if (result.ok) return result.data;
        throw result.refused ? new ToolRefusedError(result.message) : new ToolCallError("failed", result.message);
      },
    });
  };

  return async ({ userId, botId, signal }) => {
    // Listing runs nothing, so it holds no permit to redeem.
    const listing = spec.provider(() => {
      throw new Error(`${spec.id} discovery holds no permit`);
    });
    const tools = await listing.discoverTools({ userId, botId, signal });
    return tools.map((tool) => registered(tool, { userId, botId }));
  };
}

/**
 * Every provider's tools for one bot, listed in parallel. A provider that fails leaves only its own tools
 * out (each also isolates its own servers or connections); a name two providers give is dropped from
 * both, so no listing order decides which tool a rule or an approval on that name reaches.
 */
export function combineConnectorTools(sources: ReadonlyArray<{ id: string; tools: ConnectorTools }>): ConnectorTools {
  return async (scope) => {
    const listed = await Promise.all(
      sources.map(async (source) => {
        try {
          return await source.tools(scope);
        } catch (error) {
          scope.signal.throwIfAborted();
          logEvent({ event: "connector.discovery_failed", provider: source.id, errorName: error instanceof Error ? error.name : typeof error });
          return [];
        }
      }),
    );
    const claims = new Map<string, number>();
    for (const tool of listed.flat()) claims.set(tool.name, (claims.get(tool.name) ?? 0) + 1);
    return listed.flat().filter((tool) => {
      if (claims.get(tool.name) === 1) return true;
      logEvent({ event: "connector.tool_dropped", provider: tool.connector?.provider ?? "unknown", tool: tool.name, reason: "duplicate_name" });
      return false;
    });
  };
}
