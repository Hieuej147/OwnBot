import { randomBytes } from "node:crypto";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { AGENT_RELAY_HEADERS, AGENT_RELAY_REQUEST_MAX_BYTES } from "../../../packages/contracts/src/sandbox.ts";
import { OWNBOT_TOOL_NAMESPACES } from "../../../packages/contracts/src/tool-catalog.ts";
import { sameSecret } from "./authority.ts";

const RELAY_REQUEST_TIMEOUT_MS = 11 * 60_000;
/** A relayed call can wait ten minutes for approval before executing the tool. */
const RELAY_RESPONSE_TIMEOUT_MS = 15 * 60_000;
const RELAY_MAX_PENDING = 16;

type RelayHeaders = Partial<Record<(typeof AGENT_RELAY_HEADERS)[number], string>>;
export type RelayRequest = Extract<import("../../../packages/contracts/src/sandbox.ts").AgentStdioOutput, { type: "mcp_request" }>;
export type RelayResponse = { type: "mcp_response"; id: number; status: number; headers: RelayHeaders; body?: string };

function pick(source: IncomingMessage["headers"] | RelayHeaders): RelayHeaders {
  const headers: RelayHeaders = {};
  for (const name of AGENT_RELAY_HEADERS) {
    const value = source[name];
    if (typeof value === "string" && value.length <= 1024) headers[name] = value;
  }
  return headers;
}

/**
 * The MCP endpoint a provider CLI dials for OwnBot's tools: loopback of the
 * agent computer only, a bearer token of this session, and each HTTP exchange carried to the
 * worker over the session's own channel. Nothing is answered here: the worker's bridge decides.
 */
export async function openMcpRelay(send: (request: RelayRequest) => Promise<void>) {
  const token = randomBytes(32).toString("hex");
  const pending = new Map<number, ServerResponse>();
  let next = 0;
  let bufferedBytes = 0;
  const reply = (response: ServerResponse, status: number) => { if (!response.headersSent) response.writeHead(status).end(); };
  const server = createServer({ requestTimeout: RELAY_REQUEST_TIMEOUT_MS }, (request: IncomingMessage, response: ServerResponse) => {
    const header = request.headers.authorization ?? "";
    if (!header.startsWith("Bearer ") || !sameSecret(header.slice(7), token)) { request.resume(); reply(response, 401); return; }
    const namespace = OWNBOT_TOOL_NAMESPACES.find((name) => request.url === `/mcp/${name}`);
    if (!namespace && request.url !== "/mcp") { request.resume(); reply(response, 404); return; }
    const method = request.method;
    if ((method !== "GET" && method !== "POST" && method !== "DELETE") || pending.size >= RELAY_MAX_PENDING) { request.resume(); reply(response, method === "POST" ? 429 : 405); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    const release = () => {
      bufferedBytes -= size;
      size = 0;
      chunks.length = 0;
    };
    request.once("aborted", release);
    request.on("data", (chunk: Buffer) => {
      if (bufferedBytes + chunk.length > AGENT_RELAY_REQUEST_MAX_BYTES) {
        release();
        reply(response, 413);
        request.destroy();
        return;
      }
      size += chunk.length;
      bufferedBytes += chunk.length;
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (response.headersSent) { release(); return; }
      const id = ++next;
      pending.set(id, response);
      const timer = setTimeout(() => { pending.delete(id); reply(response, 504); }, RELAY_RESPONSE_TIMEOUT_MS);
      response.once("close", () => { clearTimeout(timer); pending.delete(id); });
      const body = Buffer.concat(chunks);
      chunks.length = 0;
      send({ type: "mcp_request", id, method, ...(namespace ? { namespace } : {}), headers: pick(request.headers), ...(body.length ? { body: body.toString("base64") } : {}) })
        .catch(() => reply(response, 502)).finally(release);
    });
  });
  server.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  return {
    port: (server.address() as AddressInfo).port,
    token,
    answer(frame: RelayResponse): void {
      const response = pending.get(frame.id);
      if (!response) return;
      pending.delete(frame.id);
      if (response.headersSent) return;
      response.writeHead(frame.status, pick(frame.headers)).end(frame.body ? Buffer.from(frame.body, "base64") : undefined);
    },
    close(): void {
      for (const response of pending.values()) reply(response, 502);
      pending.clear();
      server.closeAllConnections();
      server.close();
    },
  };
}
