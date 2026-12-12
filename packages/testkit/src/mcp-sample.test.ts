import type { ActionPermit, ConnectorContext } from "@ownbot/adapter-kit";
import { createMcpConnector, type McpServerConfig } from "@ownbot/adapters";
import { describe, expect, test } from "vitest";

describe.skipIf(process.env.OWNBOT_SAMPLE_MCP !== "1")("sample MCP server", () => {
  test.each(["streamable_http", "sse"] as const)("discovers and calls a tool over %s", async (transport) => {
    const port = process.env.OWNBOT_SAMPLE_MCP_PORT ?? "8130";
    const origin = `http://127.0.0.1:${port}`;
    const token = process.env.OWNBOT_SAMPLE_MCP_TOKEN;
    const config: McpServerConfig = {
      id: "sample", slug: "sample", transport,
      endpoint: `${origin}/${transport === "sse" ? "sse" : "mcp"}`,
      revision: 1, allowedTools: null,
      secret: token ? { id: "sample-token", header: "Authorization" } : null,
    };
    const failures: string[] = [];
    const connector = createMcpConnector({
      settings: { origins: new Set([origin]), privateOrigins: new Set([origin]) },
      servers: { listServers: async () => [config] },
      secrets: { load: async () => `Bearer ${token ?? ""}` },
      redeem: () => undefined,
      onDiscoveryFailure: ({ failure }) => failures.push(failure),
      onToolDropped: () => undefined,
    });
    const context: ConnectorContext = { userId: "sample-user", botId: "sample-bot", signal: new AbortController().signal };
    const tools = await connector.discoverTools(context);
    expect(failures).toEqual([]);
    const tool = tools.find((item) => item.name === "mcp__sample__echo");
    expect(tool?.route).toBeDefined();
    const result = await connector.execute(
      { tool: tool!.name, route: tool!.route, args: { text: "hello from OwnBot" } },
      { auditId: "sample" } as ActionPermit,
      context,
    );
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).toContain("hello from OwnBot");
  });
});
