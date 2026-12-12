import { MCP_TOOL_PREFIX, McpServerSlugSchema } from "./mcp.ts";

/** Every Composio tool's name starts with this, so it cannot take a built-in or an MCP tool's name. */
export const COMPOSIO_TOOL_PREFIX = "composio__";

/** The connect flow expires when Composio's own session URI does. */
export const COMPOSIO_CONNECT_TTL_MS = 10 * 60 * 1000;

/** Whether a tool name belongs to a connector, whose tools exist only while the bot may use them. */
export const isConnectorToolName = (name: string): boolean => name.startsWith(MCP_TOOL_PREFIX) || name.startsWith(COMPOSIO_TOOL_PREFIX);

/**
 * A toolkit as OwnBot allows and names it: the rules of a server slug, for the same 64-character
 * tool names. Composio's own toolkits hold its meta-tools (search, multi-execute, workbench), which
 * could run a tool the policy never sees, so they are not toolkits here.
 */
export const ComposioToolkitSlugSchema = McpServerSlugSchema.refine((slug) => !/^composio(?:$|[_-])/.test(slug), "composio's own toolkits are not allowed");
