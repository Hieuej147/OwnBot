import { randomBytes, timingSafeEqual } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { USER_COMPUTER_SCREENSHOT_TOOL, isUserComputerScreenAction, A2UI_TOOLS, AGENT_RELAY_REQUEST_MAX_BYTES, AGENT_STDIO_MAX_CHUNK, HTML_RENDER_TOOL, LIST_BOT_PEERS_TOOL, OWNBOT_TOOL_NAMESPACES, SEND_BOT_MESSAGE_TOOL, AGENT_RELAY_RESPONSE_MAX_BYTES, TOOL_CALL, TOOL_DESCRIBE, TOOL_SEARCH, UI_SHOW_TOOL, ownBotToolNamespace, storedCallTarget, type OwnBotToolNamespace, type ProviderProcess, type ProviderToolResult } from "@ownbot/adapter-kit";
import type { z } from "zod";

export interface ProviderMcpBridge {
  /** Given only to this run's provider session and its trusted local relay. */
  token: string;
  request(input: Request): Promise<Response>;
  close(): Promise<void>;
}

/**
 * A tool's JSON Schema in the form every provider CLI reads: a tuple's draft-07 `items` array becomes
 * one schema (anyOf for several). Codex refuses the array ("invalid type: map, expected a string").
 * The tool still checks each call with its own schema.
 */
export function portableToolSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(portableToolSchema);
  if (!schema || typeof schema !== "object") return schema;
  const portable: Record<string, unknown> = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, portableToolSchema(value)]));
  if (Array.isArray(portable.items)) portable.items = portable.items.length === 1 ? portable.items[0] : { anyOf: portable.items };
  return portable;
}

/**
 * strictUnions drops a free-form member ({}) from a union, but a later use of the same Zod schema still
 * points at it. Gemini refuses every request that offers such a tool, so the use becomes {} again.
 */
function withoutDroppedReferences(root: Record<string, unknown>): Record<string, unknown> {
  const exists = (reference: string) => {
    let value: unknown = root;
    for (const key of reference.split("/").slice(1)) {
      if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return false;
      value = (value as Record<string, unknown>)[key];
    }
    return true;
  };
  const copy = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(copy);
    if (!value || typeof value !== "object") return value;
    if ("$ref" in value && typeof value.$ref === "string" && !exists(value.$ref)) return {};
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, copy(entry)]));
  };
  return copy(root) as Record<string, unknown>;
}

export function providerMcpToolSchema(schema: z.ZodTypeAny): Tool["inputSchema"] {
  const generated = withoutDroppedReferences(toJsonSchemaCompat(schema as z.AnyZodObject, { strictUnions: true }));
  return { ...(portableToolSchema(generated) as Record<string, unknown>), type: "object" };
}

export function providerMcpResult(outcome: ProviderToolResult): CallToolResult {
  return { content: [
    { type: "text", text: outcome.text },
    ...(outcome.image ? [{ type: "image" as const, ...outcome.image }] : []),
  ], isError: outcome.error };
}

export function providerMcpFailure(message: string): CallToolResult {
  return providerMcpResult({ text: JSON.stringify({ error: message }), error: true });
}

export function providerMcpEndpoints(relay: NonNullable<ProviderProcess["relay"]>, tools: readonly { name: string }[]) {
  return OWNBOT_TOOL_NAMESPACES.filter((namespace) =>
    namespace === "ownbot" || tools.some(({ name }) => ownBotToolNamespace(name) === namespace)
  ).map((name) => ({ name, url: `${relay.url}/${name}` }));
}

export function isOwnBotMcpTool(name: string): boolean {
  return OWNBOT_TOOL_NAMESPACES.some((server) => name.startsWith(`mcp__${server}__`));
}

/** Only the run's listed OwnBot tools can supply rich UI argument deltas. */
export function streamedRichUiTool(name: string, tools: readonly { name: string }[], bare = false): string | undefined {
  for (const tool of [UI_SHOW_TOOL, HTML_RENDER_TOOL, TOOL_CALL]) {
    if (name === (bare ? tool : `mcp__${ownBotToolNamespace(tool)}__${tool}`) && tools.some((entry) => entry.name === tool)) return tool;
  }
}

export function hasProviderMcpTool(namespace: OwnBotToolNamespace, name: string, tools: readonly { name: string }[]) {
  return ownBotToolNamespace(name) === namespace && tools.some((tool) => tool.name === name);
}

const CLAUDE_ALWAYS_LOAD_TOOLS = new Set<string>([...A2UI_TOOLS, HTML_RENDER_TOOL, TOOL_SEARCH, TOOL_DESCRIBE, TOOL_CALL, LIST_BOT_PEERS_TOOL, SEND_BOT_MESSAGE_TOOL]);

export function listedProviderMcpTool(tool: Tool): Tool {
  const alwaysLoad = ownBotToolNamespace(tool.name) === "ownbot_browser" || CLAUDE_ALWAYS_LOAD_TOOLS.has(tool.name);
  return { ...tool, ...(alwaysLoad ? { _meta: { ...tool._meta, "anthropic/alwaysLoad": true } } : {}) };
}

export async function createProviderMcpBridge(options: {
  signal: AbortSignal;
  tools: Tool[];
  call(name: string, args: Record<string, unknown> | undefined): Promise<ProviderToolResult>;
}): Promise<ProviderMcpBridge> {
  options.signal.throwIfAborted();
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  // Stateless Streamable HTTP: a server and transport per request (the SDK refuses to reuse one).
  const serve = async (request: Request, namespace: OwnBotToolNamespace): Promise<Response> => {
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: AGENT_RELAY_REQUEST_MAX_BYTES });
    const server = new Server({ name: namespace, version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: options.tools.filter(({ name }) => ownBotToolNamespace(name) === namespace).map(listedProviderMcpTool),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, { requestId }) => {
      try {
        options.signal.throwIfAborted();
        if (!hasProviderMcpTool(namespace, params.name, options.tools)) {
          return providerMcpFailure("Tool unavailable.");
        }
        const outcome = await options.call(params.name, params.arguments);
        const result = providerMcpResult(outcome);
        const body = JSON.stringify({ jsonrpc: "2.0", id: requestId, result });
        const target = storedCallTarget({ name: params.name, arguments: JSON.stringify(params.arguments ?? {}) }).name;
        // Text results use the whole relay response; the provider's harness bounds or saves a large one.
        const relayed = !outcome.image || ((target === USER_COMPUTER_SCREENSHOT_TOOL || isUserComputerScreenAction(target)) && outcome.image.mimeType === "image/png");
        const limit = relayed ? AGENT_RELAY_RESPONSE_MAX_BYTES - 1024 : AGENT_STDIO_MAX_CHUNK;
        if (Buffer.byteLength(body) <= limit) return result;
        const marker = outcome.image ? "[Image exceeds the relay limit]" : "[Output truncated]";
        return providerMcpResult({
          text: JSON.stringify({ truncated: true, ...(outcome.error ? { error: marker } : { message: marker }) }),
          error: outcome.error,
        });
      } catch {
        return providerMcpFailure("The tool call failed.");
      }
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close().catch(() => {});
    }
  };
  return {
    token,
    async request(request) {
      const supplied = Buffer.from(request.headers.get("authorization") ?? "");
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return new Response(null, { status: 401 });
      if (options.signal.aborted) return new Response(null, { status: 410 });
      const path = new URL(request.url).pathname;
      const namespace = OWNBOT_TOOL_NAMESPACES.find((name) => path === `/mcp/${name}`);
      if (!namespace && path !== "/mcp") return new Response(null, { status: 404 });
      return serve(request, namespace ?? "ownbot");
    },
    close: async () => {},
  };
}
