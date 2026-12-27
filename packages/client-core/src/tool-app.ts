import { COMPOSIO_TOOL_PREFIX, CONNECTORS_EXECUTE_TOOL, MCP_TOOL_PREFIX, TOOL_CALL, storedCallTarget, type BotConnectionApp } from "@ownbot/contracts";
import { traceCallInput } from "./tool-line.ts";

/** Resolve the display app from the catalog already scoped by the server to this bot. */
export function readToolApp(part: Parameters<typeof traceCallInput>[0], apps: readonly BotConnectionApp[]): BotConnectionApp | undefined {
  if (apps.length === 0) return;
  let { name, args } = traceCallInput(part);
  if (name === TOOL_CALL || name === CONNECTORS_EXECUTE_TOOL) {
    name = storedCallTarget({ name, arguments: JSON.stringify(args) }).name;
  }
  const [prefix, slug, ...tool] = name.split("__");
  if (!slug || !tool.join("__")) return;
  const namespace = `${prefix}__`;
  if (namespace === COMPOSIO_TOOL_PREFIX) return apps.find(({ connectorId, app }) => connectorId === "composio" && app === slug);
  if (namespace !== MCP_TOOL_PREFIX) return;
  // Provider MCP names carry the server slug. Only an unambiguous connected app supplies a logo.
  const matches = apps.filter(({ app }) => app === slug);
  return matches.length === 1 ? matches[0] : undefined;
}
