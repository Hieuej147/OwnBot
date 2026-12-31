import { randomUUID } from "node:crypto";
import { type IncomingHttpHeaders, type IncomingMessage, type Server as HttpServer, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";

/**
 * A stand-in for an external MCP server: the real SDK server on 127.0.0.1,
 * speaking Streamable HTTP or legacy SSE, with the tools a test gives it. No network beyond loopback.
 */
export interface McpEmulatorOptions {
  transport: "streamable_http" | "sse";
  /** What it lists; a function sees the headers of the request, so it can send a credential back. */
  tools?: readonly Tool[] | ((headers: IncomingHttpHeaders) => readonly Tool[]);
  /** Tools per tools/list page; default: all on one. */
  pageSize?: number;
  /** Answers every tools/call; default: echoes the name and arguments as text. */
  onCall?: (name: string, args: unknown, headers: IncomingHttpHeaders) => CallToolResult | Promise<CallToolResult>;
  /** SSE only: the GET stream announces this as the message endpoint, whatever it is, and nothing else. */
  sseEndpointEvent?: string;
}

export interface McpEmulatorRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
}

export interface McpEmulator {
  url: string;
  origin: string;
  requests: McpEmulatorRequest[];
  calls: Array<{ name: string; args: unknown }>;
  /** How many tools/list requests it answered. */
  listCount(): number;
  /** From now on every request is answered with this redirect. */
  redirectAll(location: string, status?: number): void;
  /** From now on every POST is answered with this status and JSON body. */
  failPosts(status: number, body: string): void;
  /** Sessions a client ended with DELETE. */
  terminatedSessions: string[];
  close(): Promise<void>;
}

const ENDPOINT_PATH = "/mcp";
const MESSAGES_PATH = "/messages";

export async function startMcpEmulator(options: McpEmulatorOptions): Promise<McpEmulator> {
  const requests: McpEmulatorRequest[] = [];
  const calls: McpEmulator["calls"] = [];
  const terminatedSessions: string[] = [];
  const streamable = new Map<string, StreamableHTTPServerTransport>();
  const sse = new Map<string, SSEServerTransport>();
  let redirect: { location: string; status: number } | undefined;
  let postFailure: { status: number; body: string } | undefined;
  let lists = 0;

  const newServer = () => {
    const server = new Server({ name: "ownbot-emulator", version: "0.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, (request, extra) => {
      lists += 1;
      const tools = typeof options.tools === "function" ? options.tools((extra.requestInfo?.headers ?? {}) as IncomingHttpHeaders) : (options.tools ?? []);
      const start = Number(request.params?.cursor ?? 0);
      const size = options.pageSize ?? Math.max(tools.length, 1);
      const next = start + size;
      return { tools: tools.slice(start, next), ...(next < tools.length ? { nextCursor: String(next) } : {}) };
    });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
      calls.push({ name: params.name, args: params.arguments });
      if (options.onCall) return options.onCall(params.name, params.arguments, (extra.requestInfo?.headers ?? {}) as IncomingHttpHeaders);
      return { content: [{ type: "text", text: JSON.stringify({ name: params.name, args: params.arguments }) }] };
    });
    return server;
  };

  const handleStreamable = async (request: IncomingMessage, response: ServerResponse) => {
    const sessionId = request.headers["mcp-session-id"];
    const existing = typeof sessionId === "string" ? streamable.get(sessionId) : undefined;
    if (existing) {
      if (request.method === "DELETE" && typeof sessionId === "string") terminatedSessions.push(sessionId);
      await existing.handleRequest(request, response);
      return;
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => void streamable.set(id, transport),
    });
    await newServer().connect(transport);
    await transport.handleRequest(request, response);
  };

  const handleSse = async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === "GET" && options.sseEndpointEvent !== undefined) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`event: endpoint\ndata: ${options.sseEndpointEvent}\n\n`);
      return;
    }
    if (request.method === "GET") {
      const transport = new SSEServerTransport(MESSAGES_PATH, response);
      sse.set(transport.sessionId, transport);
      await newServer().connect(transport);
      return;
    }
    const transport = sse.get(url.searchParams.get("sessionId") ?? "");
    if (!transport) {
      response.writeHead(404).end();
      return;
    }
    await transport.handlePostMessage(request, response);
  };

  const http: HttpServer = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://emulator.invalid");
    requests.push({ method: request.method ?? "", path: url.pathname, headers: request.headers });
    if (redirect) {
      response.writeHead(redirect.status, { location: redirect.location }).end();
      return;
    }
    if (postFailure && request.method === "POST") {
      response.writeHead(postFailure.status, { "content-type": "application/json" }).end(postFailure.body);
      return;
    }
    const handled = options.transport === "sse" ? handleSse(request, response, url) : handleStreamable(request, response);
    handled.catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  return {
    url: `${origin}${ENDPOINT_PATH}`,
    origin,
    requests,
    calls,
    listCount: () => lists,
    terminatedSessions,
    redirectAll: (location, status = 307) => {
      redirect = { location, status };
    },
    failPosts: (status, body) => {
      postFailure = { status, body };
    },
    close: async () => {
      await Promise.allSettled([...streamable.values(), ...sse.values()].map((transport) => transport.close()));
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
    },
  };
}
