import { ReadableStream } from "node:stream/web";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ActionPermit, ConnectorCall, ConnectorContext, ConnectorProvider, ConnectorResult, ConnectorTool, SecretStore } from "@ownbot/adapter-kit";
import { classifyAddress, hostAddress } from "./address.ts";
import { type EndpointUrlRefusal, type EndpointUrlVerdict, checkEndpointUrl } from "./endpoint-url.ts";
import { createGuardedFetch } from "./guarded-fetch.ts";
import { GuardedHttpError, type GuardedHttpFailure, type Resolver } from "./guarded-http.ts";

const LIST_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 60_000;
/** How long a server gets to end a session the work no longer waits for. */
const TERMINATE_TIMEOUT_MS = 2_000;
const MAX_TOOLS_PER_SERVER = 250;
const MAX_LIST_PAGES = 20;
const TOOL_CACHE_TTL_MS = 60_000;
/** Most bytes read from one response. The result the model reads is cut further by toolOutcome. */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_DESCRIPTION_CHARS = 1024;
const MAX_REPORTED_NAME_CHARS = 128;
const REDACTED = "[redacted]";
/** A credential part shorter than this is not looked for alone: it would hit ordinary text. */
const MIN_SECRET_PART_LENGTH = 8;
/** As contracts McpServerSlugSchema (adapters do not depend on contracts): a name means one server's tool. */
const SLUG = /^[a-z0-9](?:[a-z0-9_-]{0,22}[a-z0-9-])?$/;
const TOOL_NAME = /^[A-Za-z0-9_-]+$/;
/** The limit OpenAI-style function names have; a longer name would fail the whole model request. */
const MAX_NAMESPACED_NAME_LENGTH = 64;
const CONNECTOR_ID = "mcp";

/** A secret's value on its header, held for one client; never stored, logged or sent anywhere else. */
interface McpCredential {
  header: string;
  value: string;
}

/** Where MCP servers may be (MCP_ORIGINS, MCP_PRIVATE_ORIGINS); nothing is allowed by default. */
export interface McpSettings {
  origins: ReadonlySet<string>;
  /** The listed origins that may resolve to private or loopback addresses. */
  privateOrigins: ReadonlySet<string>;
}

export interface McpServerConfig {
  id: string;
  slug: string;
  transport: "streamable_http" | "sse";
  endpoint: string;
  revision: number;
  /** The tools this bot may use, by the server's own names; null: every tool the server lists. */
  allowedTools: readonly string[] | null;
  /** The user's secret to send and its header; the value is read only when a request is about to leave. */
  secret: ({ id: string; header: string } & ({ userId?: string; kind?: undefined } | { userId: string; kind: "member" })) | null;
}

/** The servers one bot of one user may use now. The only way to a server: there is no default list. */
export interface McpServerSource {
  listServers(scope: { userId: string; botId: string }): Promise<McpServerConfig[]>;
}

/** Why a server could not be used; never carries what the server sent. */
export type McpFailure = EndpointUrlRefusal | GuardedHttpFailure | "invalid_slug" | "timeout" | "protocol_error" | "secret_unavailable";

/** A tool the server listed that the model will not get; `tool` is null for tools on pages never read. */
export interface McpDroppedTool {
  serverId: string;
  /** Cleaned of control characters and credentials, bounded; still text from the server. */
  tool: string | null;
  reason: "invalid_name" | "name_too_long" | "duplicate_name" | "tool_limit" | "invalid_schema";
}

export interface McpConnectorOptions {
  settings: McpSettings;
  servers: McpServerSource;
  /** Reads a server's secret on the request path only. */
  secrets: Pick<SecretStore, "load">;
  loadMemberCredential?(scope: { userId: string; serverId: string; id: string }): Promise<string>;
  /** ActionGateway.redeem: called with the permit before a call leaves. */
  redeem(permit: ActionPermit): void;
  /** A server's tools were left out of a discovery; the others are unaffected. */
  onDiscoveryFailure(failure: { serverId: string; failure: McpFailure }): void;
  /** One tool of a server was left out; the caller logs it. */
  onToolDropped(dropped: McpDroppedTool): void;
  /** A request carrying the server's secret was written to the connection. */
  onSecretSent?(): void;
  /** Default: the system resolver. */
  resolve?: Resolver;
  /** Default: 15 s for a listing, 60 s for a call, each from connect to last byte. */
  timeouts?: { listMs: number; callMs: number };
  /** Keeps what servers listed between discoveries. Default: every discovery lists again. */
  cache?: McpToolCache;
  /**
   * Whether a listed tool's input schema is usable; one that is not is dropped with the listing, so
   * the model is never offered it. Given the very object the tool will carry. Default: any schema.
   */
  acceptsInputSchema?(schema: Record<string, unknown>): boolean;
}

/** One server's tools as it listed them for one user, before any bot's grant is applied. */
export interface McpToolCache {
  get(key: McpToolCacheKey): ConnectorTool[] | undefined;
  set(key: McpToolCacheKey, tools: ConnectorTool[]): void;
}

export interface McpToolCacheKey {
  userId: string;
  serverId: string;
  revision: number;
  credentialRevision?: string;
}

/**
 * An in-process cache. A change to a server counts a revision, so it is a new key;
 * a failed listing is never stored. Expired entries go whenever one is stored.
 */
export function createMcpToolCache(options: { ttlMs?: number; now?: () => number } = {}): McpToolCache {
  const ttlMs = options.ttlMs ?? TOOL_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  const entries = new Map<string, { tools: ConnectorTool[]; expiresAt: number }>();
  const keyOf = (key: McpToolCacheKey) => JSON.stringify([key.userId, key.serverId, key.revision, key.credentialRevision]);
  return {
    get(key) {
      const entry = entries.get(keyOf(key));
      return entry && entry.expiresAt > now() ? entry.tools : undefined;
    },
    set(key, tools) {
      const time = now();
      for (const [stored, entry] of entries) if (entry.expiresAt <= time) entries.delete(stored);
      entries.set(keyOf(key), { tools, expiresAt: time + ttlMs });
    },
  };
}

/**
 * The stored rules of an MCP endpoint: those of any remote endpoint, and an address literal that is
 * private only on an origin listed as such. A name is resolved, and checked the same way, on each dial.
 */
export function checkMcpEndpoint(raw: string, settings: Pick<McpSettings, "origins" | "privateOrigins">): EndpointUrlVerdict {
  const verdict = checkEndpointUrl(raw, settings.origins);
  if (!verdict.ok) return verdict;
  // A token in a query would sit in plain text in the row and on screen: it belongs in a secret.
  if (raw.includes("?")) return { ok: false, reason: "query_not_allowed" };
  const url = new URL(verdict.url);
  const address = hostAddress(url.hostname);
  if (address !== null && classifyAddress(address) === "private" && !settings.privateOrigins.has(url.origin)) {
    return { ok: false, reason: "address_not_allowed" };
  }
  return verdict;
}

class McpUnusableError extends Error {
  /** `answer`: what the server itself replied (a protocol or HTTP error), redacted and cut, for the bot only. */
  constructor(readonly failure: McpFailure, readonly answer?: string) {
    super(`mcp server unusable: ${failure}`);
    this.name = "McpUnusableError";
  }
}

const SERVER_ANSWER_MAX_CHARS = 8192;
/** The SSE transport reports an HTTP error status of a POST as a plain Error. */
const SSE_POST_ERROR = /^Error POSTing to endpoint \(HTTP \d{3}\): /;

/**
 * The server's own reply in a failed request, as the SDK words it: a JSON-RPC error with its data, or an
 * HTTP error status with the body. Failures of OwnBot's guard or of the SDK itself are not replies.
 */
function serverAnswer(error: unknown): string | undefined {
  if (error instanceof McpError) return error.data === undefined ? error.message : `${error.message} ${JSON.stringify(error.data)}`;
  // These keep the HTTP status in `code`, not in the text.
  if (error instanceof StreamableHTTPError || error instanceof SseError) {
    return typeof error.code === "number" && error.code >= 100 ? `HTTP ${error.code}: ${error.message}` : error.message;
  }
  return error instanceof Error && SSE_POST_ERROR.test(error.message) ? error.message : undefined;
}

const namespacedName = (slug: string, tool: string) => `mcp__${slug}__${tool}`;
const validSlug = (slug: string) => SLUG.test(slug) && !slug.includes("__");

export type Redact = <T>(value: T) => T;

/**
 * Replaces a credential a server sent back, in any string, key or number of a JSON value, so it
 * reaches neither the model nor the event log (rakazo connector-safety.ts:17). Looks for the whole
 * value and for its token without a scheme; an encoded or split copy is not recognized.
 */
export function createRedact(credential: Pick<McpCredential, "value"> | undefined): Redact {
  if (!credential) return (value) => value;
  const token = credential.value.trim().split(/\s+/).at(-1) ?? "";
  const secrets = token.length >= MIN_SECRET_PART_LENGTH ? [credential.value, token] : [credential.value];
  const inText = (text: string) => secrets.reduce((kept, secret) => kept.replaceAll(secret, REDACTED), text);
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return inText(value);
    if (typeof value === "number") return inText(String(value)) === String(value) ? value : REDACTED;
    if (Array.isArray(value)) return value.map(walk);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [inText(key), walk(item)]));
  };
  return <T>(value: T) => walk(value) as T;
}

/** Server text the model will read: no control characters other than tab and newline, bounded. */
export function untrustedDescription(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").slice(0, MAX_DESCRIPTION_CHARS);
}

/** A tool name that failed its checks, as a log may show it. */
export function reportedName(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, MAX_REPORTED_NAME_CHARS);
}

/**
 * The response with a body that reports a guarded failure (too large, silent, cut). The SDK only
 * logs one and leaves the request pending, which would turn it into a timeout at the deadline.
 */
function watchedBody(response: Response, onFailure: (failure: GuardedHttpFailure) => void): Response {
  const body = response.body as unknown as AsyncIterable<Uint8Array> | null;
  if (!body) return response;
  async function* read() {
    try {
      yield* body!;
    } catch (error) {
      if (error instanceof GuardedHttpError) onFailure(error.failure);
      throw error;
    }
  }
  const stream = ReadableStream.from(read()) as unknown as ConstructorParameters<typeof Response>[0];
  return new Response(stream, { status: response.status, headers: response.headers });
}

/**
 * Runs `work` on a new client, closed right after: a session is never shared.
 * Every request of the SDK goes through the fetch built here: same origin as the checked endpoint,
 * guarded dial, and any redirect refused, including the same-origin ones the SDK follows by default
 * (its `redirect: "manual"` is overridden on purpose). A secret is read once, by the first request
 * of the client, and lives as long as the client: never across a run.
 */
async function withClient<T>(
  server: McpServerConfig,
  options: Pick<McpConnectorOptions, "settings" | "secrets" | "loadMemberCredential" | "resolve" | "onSecretSent">,
  context: { userId: string; signal: AbortSignal; timeoutMs: number },
  work: (client: Client, signal: AbortSignal, redact: Redact) => Promise<T>,
): Promise<T> {
  const checked = checkEndpointUrl(server.endpoint, options.settings.origins);
  if (!checked.ok) throw new McpUnusableError(checked.reason);
  const endpoint = new URL(checked.url);
  let credential: McpCredential | undefined;
  let credentialRead: Promise<void> | undefined;
  async function readCredential(secret: NonNullable<McpServerConfig["secret"]>) {
    let value: string;
    if (secret.kind === "member") {
      if (secret.userId !== context.userId || !options.loadMemberCredential) throw new McpUnusableError("secret_unavailable");
      value = await options.loadMemberCredential({ userId: secret.userId, serverId: server.id, id: secret.id });
    } else {
      value = await options.secrets.load({ userId: secret.userId ?? context.userId, id: secret.id });
    }
    credential = { header: secret.header, value };
  }
  const dial = createGuardedFetch({
    allowPrivate: options.settings.privateOrigins.has(endpoint.origin),
    connectTimeoutMs: context.timeoutMs,
    idleTimeoutMs: context.timeoutMs,
    maxBodyBytes: MAX_RESPONSE_BYTES,
    ...(options.resolve ? { resolve: options.resolve } : {}),
    // Once read, the credential is on every request of this client.
    onRequestSent: () => {
      if (credential) options.onSecretSent?.();
    },
  });
  const deadline = AbortSignal.timeout(context.timeoutMs);
  const bodyFailed = new AbortController();
  let signal = AbortSignal.any([context.signal, deadline, bodyFailed.signal]);
  // The SDK replaces a guarded failure by its own error on some paths (SSE): the first one is kept.
  let firstFailure: McpFailure | undefined;

  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (new URL(String(input)).origin !== endpoint.origin) {
      throw new TypeError("mcp request left the endpoint origin");
    }
    if (server.secret) {
      try {
        await (credentialRead ??= readCredential(server.secret));
      } catch {
        // Nothing leaves without the credential the server is configured with.
        firstFailure ??= "secret_unavailable";
        throw new TypeError("mcp secret unavailable");
      }
    }
    const headers = new Headers(init?.headers);
    if (credential) {
      headers.set(credential.header, credential.value);
      // What goes out may differ (a header drops outer whitespace): that is the value to redact.
      credential.value = headers.get(credential.header) ?? credential.value;
    }
    try {
      const response = await dial(input, {
        ...init,
        headers,
        redirect: "error",
        signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
      });
      // The optional GET stream of Streamable HTTP answers nothing: losing it fails no request.
      if (init?.method !== "POST" && server.transport !== "sse") return response;
      return watchedBody(response, (failure) => {
        firstFailure ??= failure;
        bodyFailed.abort();
      });
    } catch (error) {
      if (error instanceof GuardedHttpError) firstFailure ??= error.failure;
      throw error;
    }
  };

  const transport =
    server.transport === "sse"
      ? new SSEClientTransport(endpoint, { fetch })
      : new StreamableHTTPClientTransport(endpoint, { fetch });
  const client = new Client({ name: "ownbot", version: "0.1.0" }, { capabilities: {} });
  try {
    await client.connect(transport, { signal, timeout: context.timeoutMs });
    return await work(client, signal, createRedact(credential));
  } catch (error) {
    context.signal.throwIfAborted();
    if (firstFailure) throw new McpUnusableError(firstFailure);
    if (deadline.aborted || (error instanceof McpError && error.code === ErrorCode.RequestTimeout)) {
      throw new McpUnusableError("timeout");
    }
    // Redacted whole before the cut, so no part of the credential is left at the edge.
    const answer = serverAnswer(error);
    throw new McpUnusableError("protocol_error",
      answer === undefined ? undefined : Array.from(createRedact(credential)(answer)).slice(0, SERVER_ANSWER_MAX_CHARS).join(""));
  } finally {
    if (transport instanceof StreamableHTTPClientTransport && !context.signal.aborted) {
      signal = AbortSignal.any([context.signal, AbortSignal.timeout(TERMINATE_TIMEOUT_MS)]);
      await transport.terminateSession().catch(() => undefined);
    }
    await client.close().catch(() => undefined);
  }
}

async function listServerTools(server: McpServerConfig, options: McpConnectorOptions, context: ConnectorContext): Promise<ConnectorTool[]> {
  if (!validSlug(server.slug)) throw new McpUnusableError("invalid_slug");
  const listMs = options.timeouts?.listMs ?? LIST_TIMEOUT_MS;
  return withClient(server, options, { userId: context.userId, signal: context.signal, timeoutMs: listMs }, async (client, signal, redact) => {
    const drop = (tool: string | null, reason: McpDroppedTool["reason"]) =>
      options.onToolDropped({ serverId: server.id, tool: tool === null ? null : reportedName(redact(tool)), reason });
    const tools: ConnectorTool[] = [];
    const credentialRevision = memberCredentialRevision(server);
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES && tools.length < MAX_TOOLS_PER_SERVER; page += 1) {
      const result = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: listMs });
      for (const tool of result.tools) {
        const name = namespacedName(server.slug, tool.name);
        if (tools.length >= MAX_TOOLS_PER_SERVER) {
          drop(tool.name, "tool_limit");
          continue;
        }
        if (!TOOL_NAME.test(tool.name) || redact(tool.name) !== tool.name) {
          drop(tool.name, "invalid_name");
          continue;
        }
        if (name.length > MAX_NAMESPACED_NAME_LENGTH) {
          drop(tool.name, "name_too_long");
          continue;
        }
        const inputSchema = redact(tool.inputSchema);
        if (options.acceptsInputSchema?.(inputSchema) === false) {
          drop(tool.name, "invalid_schema");
          continue;
        }
        tools.push({
          name,
          description: untrustedDescription(redact(tool.description ?? tool.title ?? tool.name)),
          inputSchema,
          ...(tool.annotations?.readOnlyHint !== undefined ? { readOnly: tool.annotations.readOnlyHint } : {}),
          route: {
            connectorId: CONNECTOR_ID,
            resourceId: server.id,
            resourceRevision: server.revision,
            ...(credentialRevision ? { credentialRevision } : {}),
            toolName: tool.name,
            catalogGroup: server.slug,
          },
        });
      }
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    if (cursor) drop(null, "tool_limit");
    return tools;
  });
}

const memberCredentialRevision = (server: McpServerConfig) => server.secret?.kind === "member" ? server.secret.id : undefined;

const allowedFor = (server: McpServerConfig, toolName: string) => server.allowedTools === null || server.allowedTools.includes(toolName);

/** What the server lists, from the cache when it holds this revision for this user. */
async function cachedServerTools(server: McpServerConfig, options: McpConnectorOptions, context: ConnectorContext): Promise<ConnectorTool[]> {
  // Before the cache: a listing never outlives the origin it came from.
  const checked = checkEndpointUrl(server.endpoint, options.settings.origins);
  if (!checked.ok) throw new McpUnusableError(checked.reason);
  const key = { userId: context.userId, serverId: server.id, revision: server.revision, credentialRevision: memberCredentialRevision(server) };
  const cached = options.cache?.get(key);
  if (cached) return cached;
  const tools = await listServerTools(server, options, context);
  options.cache?.set(key, tools);
  return tools;
}

/**
 * MCP as a ConnectorProvider: remote servers only, each named by the source, each
 * tool named `mcp__<slug>__<tool>` so it cannot take a built-in tool's name. What a server sends
 * (names, descriptions, schemas, results) is data: it decides no routing and no policy here.
 */
export function createMcpConnector(options: McpConnectorOptions): ConnectorProvider {
  return {
    async discoverTools(context) {
      const servers = await options.servers.listServers({ userId: context.userId, botId: context.botId });
      const groups = await Promise.all(
        servers.map(async (server) => {
          try {
            // The grant is the bot's and the cache the user's: applied after, never stored.
            const tools = await cachedServerTools(server, options, context);
            return tools.filter((tool) => tool.route !== undefined && allowedFor(server, tool.route.toolName));
          } catch (error) {
            context.signal.throwIfAborted();
            options.onDiscoveryFailure({
              serverId: server.id,
              failure: error instanceof McpUnusableError ? error.failure : "protocol_error",
            });
            return [];
          }
        }),
      );
      // A server may list one name twice: a name means one tool or none.
      const byName = new Map<string, ConnectorTool>();
      for (const tool of groups.flat()) {
        if (byName.has(tool.name)) options.onToolDropped({ serverId: tool.route?.resourceId ?? "", tool: tool.name, reason: "duplicate_name" });
        else byName.set(tool.name, tool);
      }
      return [...byName.values()];
    },

    async execute(call: ConnectorCall, permit: ActionPermit, context: ConnectorContext): Promise<ConnectorResult> {
      options.redeem(permit);
      const callMs = options.timeouts?.callMs ?? CALL_TIMEOUT_MS;
      const route = call.route;
      if (route?.connectorId !== CONNECTOR_ID) return { ok: false, refused: true, message: "mcp route required" };
      const servers = await options.servers.listServers({ userId: context.userId, botId: context.botId });
      const server = servers.find((candidate) => candidate.id === route.resourceId && candidate.revision === route.resourceRevision &&
        memberCredentialRevision(candidate) === route.credentialRevision);
      // The grant as it is now; the name the gateway decided on must be the tool that runs.
      if (!server || !allowedFor(server, route.toolName) || call.tool !== namespacedName(server.slug, route.toolName)) {
        return { ok: false, refused: true, message: "mcp tool is not available" };
      }
      const checked = checkEndpointUrl(server.endpoint, options.settings.origins);
      if (!checked.ok) return { ok: false, refused: true, message: `mcp server is not allowed: ${checked.reason}` };
      try {
        return await withClient(server, options, { userId: context.userId, signal: context.signal, timeoutMs: callMs }, async (client, signal, redact) => {
          const result = await client.callTool({ name: route.toolName, arguments: call.args }, undefined, { signal, timeout: callMs });
          // A tool's own error is a result the model may act on; _meta is left out.
          return { ok: true, data: redact({ content: result.content, structuredContent: result.structuredContent, isError: result.isError ?? false }) };
        });
      } catch (error) {
        context.signal.throwIfAborted();
        // The server's own error is what the bot can act on (ask for less, fix an argument); OwnBot's code otherwise.
        return { ok: false, message: `mcp call failed: ${error instanceof McpUnusableError ? error.answer ?? error.failure : "protocol_error"}` };
      }
    },
  };
}
