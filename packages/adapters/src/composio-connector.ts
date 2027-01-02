import { createHash } from "node:crypto";
import type { ActionPermit, ConnectorCall, ConnectorContext, ConnectorProvider, ConnectorResult, ConnectorTool, ManagedConnectorAccounts } from "@ownbot/adapter-kit";
import type { Composio } from "@composio/core";
import { type McpToolCache, type Redact, createRedact, reportedName, untrustedDescription } from "./mcp-connector.ts";

const LIST_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 15_000;
const ACCOUNT_PAGE_SIZE = 50;
const MAX_ACCOUNT_PAGES = 10;
/** Read page by page up to this many; more is reported once as tool_limit. */
const MAX_TOOLS_PER_TOOLKIT = 1000;
const TOOL_PAGE_SIZE = 250;
const MAX_TOOL_PAGES = 10;
/** The limit OpenAI-style function names have; a longer name would fail the whole model request. */
const MAX_NAMESPACED_NAME_LENGTH = 64;
/** As BotConnectionGrantBodySchema: a slug a grant could not name is not a tool. */
const MAX_TOOL_SLUG_LENGTH = 128;
const NAME_HASH_LENGTH = 6;
const TOOL_SLUG = /^[A-Za-z0-9_-]+$/;
/** Composio's router tools (search, multi-execute, manage connections, workbench): they hide the tool that really runs. */
const META_TOOL_SLUG = /^COMPOSIO_/i;
const READ_ONLY_HINT = "readOnlyHint";
const WRITE_HINTS = ["createHint", "updateHint", "destructiveHint"];
const CONNECTOR_ID = "composio";

/**
 * How a connection is completed (COMPOSIO_CONNECT_MODE). "reconcile", the default, as
 * rakazo: the person finishes at Composio, then OwnBot links the one new active account it finds for
 * the user and toolkit. "verifier": Composio's callback identity verifier redirects to the public origin.
 */
export type ComposioConnectSettings = { connectMode: "reconcile" } | { connectMode: "verifier"; /** The https origin of the connect link, the state cookie and the verifier callback. */ publicOrigin: string };

/** COMPOSIO_*: off unless an operator sets them. */
export type ComposioSettings = {
  apiKey: string;
  /** Default https://backend.composio.dev. The SDK takes no fetch: it contacts this origin only (composio-network test). */
  baseUrl: string;
  /** The toolkits users may connect. */
  toolkits: ReadonlySet<string>;
} & ComposioConnectSettings;

/** Why a toolkit's tools could not be listed, or a call to Composio failed; never what it sent. */
export type ComposioFailure = "timeout" | "unauthorized" | "not_found" | "unavailable" | "invalid_response";

/**
 * What an operator needs to see about a failed request, for the server log only (never a response).
 * `message` is never Composio's free text, which may repeat arguments or tokens: only an API key error's
 * (slug APIKey_*, naming the route or permission), cut and scrubbed, or OwnBot's own fixed text.
 */
export interface ComposioFailureDetail {
  errorName: string;
  status?: number;
  code?: string;
  slug?: string;
  message?: string;
}

export class ComposioRequestError extends Error {
  constructor(
    readonly failure: ComposioFailure,
    readonly detail: ComposioFailureDetail = { errorName: "ComposioRequestError" },
    /** Composio's own reply, for the bot that made the call only: never logged, never in a response. */
    readonly answer?: string,
  ) {
    super(`composio request failed: ${failure}`);
    this.name = "ComposioRequestError";
  }
}

const FAILURE_MESSAGE_MAX_CHARS = 200;
/** How much of Composio's reply to a failed call the bot reads. */
const ANSWER_MAX_CHARS = 8192;
/** What a logged code, slug or error name may look like; anything else is text and stays out. */
const IDENTIFIER = /^[A-Za-z0-9_.:\/@-]{1,80}$/;
const API_KEY_SLUG_PREFIX = "APIKey_";
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
/** Composio's ids (connected account, auth config, link token, session): a prefix is enough to tell them apart. */
const COMPOSIO_ID_IN_TEXT = /\b(ca|ac|lt|trs)_([A-Za-z0-9]{0,3})[A-Za-z0-9_-]*/g;

/** Text from Composio as the log may hold it: no key, no URL, no full id, bounded. */
export function scrubComposioText(text: string, apiKey: string): string {
  const keyless = apiKey ? text.replaceAll(apiKey, "[redacted]") : text;
  const scrubbed = keyless.replace(URL_IN_TEXT, "[url]").replace(COMPOSIO_ID_IN_TEXT, "$1_$2…");
  return Array.from(scrubbed).slice(0, FAILURE_MESSAGE_MAX_CHARS).join("");
}

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : typeof value === "number" ? String(value) : undefined;

/**
 * Status, Composio's error code, slug and message as it sent them, from the error or what it wraps: the
 * HTTP client's error carries the response's envelope as `details`, the SDK may wrap it as `cause`.
 */
function readFailure(error: unknown) {
  const chain: Array<Record<string, unknown>> = [];
  for (let current: unknown = error; chain.length < 4 && typeof current === "object" && current !== null; current = (current as { cause?: unknown }).cause) {
    chain.push(current as Record<string, unknown>);
  }
  const first = <T>(read: (entry: Record<string, unknown>) => T | undefined): T | undefined => chain.map(read).find((value) => value !== undefined);
  const objectOf = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  /** Composio's envelope is { error: { message, code, slug, status } }; the error itself may hold it parsed or as text. */
  const envelopeOf = (body: unknown) => objectOf(objectOf(body)?.error) ?? undefined;
  const envelope = first((entry) => {
    const parsed = objectOf(entry.details) ?? envelopeOf(entry.error) ?? envelopeOf(entry.body);
    if (parsed) return parsed;
    // The SDK's compat client builds its message as "<status> <body>".
    const text = typeof entry.message === "string" ? /^\d{3} (\{[\s\S]*\})$/.exec(entry.message)?.[1] : undefined;
    if (!text) return undefined;
    try {
      return envelopeOf(JSON.parse(text));
    } catch {
      return undefined;
    }
  });
  const tag = (error as { _tag?: unknown } | null)?._tag;
  return {
    status: first((entry) => (typeof entry.status === "number" ? entry.status : typeof entry.statusCode === "number" ? entry.statusCode : undefined)),
    code: textOf(envelope?.code) ?? first((entry) => (typeof entry.code === "string" ? entry.code : undefined)),
    slug: textOf(envelope?.slug),
    message: textOf(envelope?.message),
    name: typeof tag === "string" ? tag : error instanceof Error ? error.name : typeof error,
  };
}

/** What the server log may hold of a failure (see ComposioFailureDetail). */
function failureDetail(failure: ReturnType<typeof readFailure>, apiKey: string): ComposioFailureDetail {
  // Identifiers only: a code or slug that is not one is left out rather than logged as text.
  const identifier = (value: string | undefined) => (value !== undefined && IDENTIFIER.test(value) ? value : undefined);
  const code = identifier(failure.code);
  const slug = identifier(failure.slug);
  // Composio's free text may repeat a call's arguments or a user's tokens, so it is never logged; the
  // one exception is an API key error, whose text names the route or permission the key lacks.
  const message = slug?.startsWith(API_KEY_SLUG_PREFIX) ? failure.message : undefined;
  const status = failure.status;
  return {
    errorName: identifier(failure.name) ?? "Error",
    ...(status !== undefined ? { status } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(slug !== undefined ? { slug } : {}),
    ...(message !== undefined ? { message: scrubComposioText(message, apiKey) } : {}),
  };
}

/**
 * Composio's reply as the bot may read it, e.g. "HTTP 413 Upstream_PayloadTooLarge (code 1613): <message>":
 * its own words, so the bot can act on them (ask for less, fix an argument). Undefined when Composio sent
 * no reply (a network failure). The key is redacted here; the caller redacts the account and cuts it.
 */
function composioAnswer(failure: ReturnType<typeof readFailure>, apiKey: string): string | undefined {
  const { status, code, slug, message } = failure;
  if (status === undefined && slug === undefined && message === undefined) return undefined;
  const head = [status !== undefined ? `HTTP ${status}` : undefined, slug, code !== undefined ? `(code ${code})` : undefined]
    .filter((part) => part !== undefined).join(" ");
  const text = [head || undefined, message].filter((part) => part !== undefined).join(": ");
  return apiKey ? text.replaceAll(apiKey, "[redacted]") : text;
}

/** One tool as Composio lists it. */
export interface ComposioRawTool {
  slug: string;
  name: string;
  description?: string | undefined;
  inputParameters?: Record<string, unknown> | undefined;
  tags?: string[] | undefined;
  toolkitSlug?: string | undefined;
}

export interface ComposioExecution {
  data: unknown;
  error: string | null;
  successful: boolean;
}

export interface ComposioClient extends ManagedConnectorAccounts {
  /** `complete`: every tool of the toolkit was read; false when `limit` stopped the reading. */
  listTools(input: { toolkit: string; limit: number; signal: AbortSignal }): Promise<{ tools: ComposioRawTool[]; complete: boolean }>;
  executeTool(input: { slug: string; userId: string; connectedAccountId: string; args: Record<string, unknown>; signal: AbortSignal }): Promise<ComposioExecution>;
}

function failureOf(error: unknown): ComposioFailure {
  if (error instanceof DOMException && error.name === "TimeoutError") return "timeout";
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 404) return "not_found";
  return status === undefined ? "invalid_response" : "unavailable";
}

/**
 * Runs one SDK request; its error, which may repeat what was sent or received, never goes further:
 * only the fixed failure, the scrubbed detail for the log, and Composio's own reply for the calling bot.
 */
async function request<T>(signal: AbortSignal, timeoutMs: number, apiKey: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    return await work(AbortSignal.any([signal, deadline]));
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ComposioRequestError) throw error;
    if (deadline.aborted) throw new ComposioRequestError("timeout", { errorName: "TimeoutError" });
    const failure = readFailure(error);
    throw new ComposioRequestError(failureOf(error), failureDetail(failure, apiKey), composioAnswer(failure, apiKey));
  }
}

/** One page of GET /tools as the API client returns it (snake_case, before the SDK's changes). */
interface ToolsPage {
  items: Array<{ slug: string; name: string; description?: string; input_parameters?: unknown; tags?: string[]; toolkit?: { slug?: string } }>;
  next_cursor?: string | null;
}

/**
 * The SDK's own API client and toolkit versions, which `getRawComposioTools` uses for one page only.
 * Both are internal to the pinned 0.26.0 (a protected and a private field), so they are checked at run
 * time: undefined when absent, and the caller reads one page as before.
 */
function pagedToolList(composio: Composio):
  | { list(params: Record<string, unknown>, options: { signal: AbortSignal }): Promise<ToolsPage>; toolkitVersions: unknown }
  | undefined {
  const tools = (composio as unknown as { client?: { tools?: { list?: unknown } } }).client?.tools;
  if (typeof tools?.list !== "function") return undefined;
  const list = tools.list as (params: Record<string, unknown>, options: { signal: AbortSignal }) => Promise<ToolsPage>;
  return {
    list: (params, options) => list.call(tools, params, options),
    toolkitVersions: (composio.tools as unknown as { toolkitVersions?: unknown }).toolkitVersions,
  };
}

/**
 * The SDK, loaded on first use so that nothing of it runs while Composio is off. Telemetry is a
 * process-wide singleton and the log level is read when the SDK is imported, so both are settled first:
 * its log lines could hold what this adapter must never log, and they would bypass the server's logger.
 */
async function loadSdk(settings: Pick<ComposioSettings, "apiKey" | "baseUrl">): Promise<Composio> {
  process.env.TELEMETRY_DISABLED = "true";
  process.env.COMPOSIO_LOG_LEVEL = "silent";
  const { Composio: Sdk } = await import("@composio/core");
  return new Sdk({
    apiKey: settings.apiKey,
    baseURL: settings.baseUrl,
    allowTracking: false,
    disableVersionCheck: true,
    dangerouslyAllowAutoUploadDownloadFiles: false,
    fileUploadDirs: false,
  });
}

/**
 * Composio over `@composio/core`: its session is used only to authorize, with direct tools and no router
 * tools; tools are listed and run through `tools`, one at a time, on the account the server stored.
 */
export function createComposioClient(settings: Pick<ComposioSettings, "apiKey" | "baseUrl">): ComposioClient {
  let sdk: Promise<Composio> | undefined;
  const load = () => (sdk ??= loadSdk(settings));
  const allowedRedirect = (raw: string | null | undefined): string => {
    // The link is opened by a person, so it must be Composio's: https, or the configured origin (an emulator).
    try {
      const url = new URL(raw ?? "");
      if (!url.username && !url.password && (url.protocol === "https:" || url.origin === new URL(settings.baseUrl).origin)) return url.href;
    } catch {
      // Falls through: not a URL.
    }
    throw new ComposioRequestError("invalid_response", { errorName: "ComposioRequestError", message: "the connect link is not an https URL" });
  };

  return {
    async beginConnect({ userId, toolkit, callbackUrl, signal }) {
      return request(signal, CONNECT_TIMEOUT_MS, settings.apiKey, async (bound) => {
        const composio = await load();
        const session = await composio.create(
          userId,
          { sessionPreset: "direct_tools", toolkits: [toolkit], manageConnections: false, sandbox: { enable: false } },
          { signal: bound },
        );
        // Its public type takes no request options: the client's own 60 s timeout bounds this one. Without a
        // callback Composio ends the flow on its own page.
        const connection = await session.authorize(toolkit, callbackUrl === undefined ? undefined : { callbackUrl });
        return { redirectUrl: connection.redirectUrl ?? "" };
      }).then(({ redirectUrl }) => ({ redirectUrl: allowedRedirect(redirectUrl) }));
    },

    async completeConnect({ userId, sessionUri, signal }) {
      return request(signal, CONNECT_TIMEOUT_MS, settings.apiKey, async (bound) => {
        const composio = await load();
        const done = await composio.connectedAccounts.completeAuth({ userId, sessionUri }, { signal: bound });
        return { connectedAccountId: done.connectedAccountId, toolkit: done.toolkitSlug.toLowerCase() };
      });
    },

    async accountIsActive({ userId, toolkit, connectedAccountId, signal }) {
      return request(signal, CONNECT_TIMEOUT_MS, settings.apiKey, async (bound) => {
        const composio = await load();
        // The API no longer promises the user on an account, only reading by user.
        const page = await composio.connectedAccounts.list({ userIds: [userId], toolkitSlugs: [toolkit], statuses: ["ACTIVE"] }, { signal: bound });
        return page.items.some((account) => account.id === connectedAccountId);
      });
    },

    async listActiveAccounts({ userId, toolkit, signal }) {
      return request(signal, CONNECT_TIMEOUT_MS, settings.apiKey, async (bound) => {
        const composio = await load();
        const found: Array<{ id: string; createdAt: Date }> = [];
        let cursor: string | undefined;
        for (let page = 0; page < MAX_ACCOUNT_PAGES; page += 1) {
          const result = await composio.connectedAccounts.list(
            { userIds: [userId], toolkitSlugs: [toolkit], statuses: ["ACTIVE"], orderBy: "created_at", limit: ACCOUNT_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
            { signal: bound },
          );
          for (const account of result.items) {
            // Filtered again here: a link is only ever made from an answer that says exactly this.
            if (account.status !== "ACTIVE" || account.isDisabled || account.toolkit.slug.toLowerCase() !== toolkit) continue;
            const createdAt = new Date(account.createdAt);
            if (Number.isNaN(createdAt.getTime())) throw new ComposioRequestError("invalid_response", { errorName: "ComposioRequestError", message: "an account has no valid creation time" });
            found.push({ id: account.id, createdAt });
          }
          cursor = result.nextCursor ?? undefined;
          if (!cursor) return found;
        }
        // More than the pages read: an account could be missed, so nothing is decided on a partial list.
        throw new ComposioRequestError("invalid_response", { errorName: "ComposioRequestError", message: "more accounts than the pages read" });
      });
    },

    async deleteAccount({ connectedAccountId, signal }) {
      try {
        await request(signal, CONNECT_TIMEOUT_MS, settings.apiKey, async (bound) => {
          const composio = await load();
          await composio.connectedAccounts.delete(connectedAccountId, { signal: bound });
        });
      } catch (error) {
        if (!(error instanceof ComposioRequestError && error.failure === "not_found")) throw error;
      }
    },

    async describeToolkits({ slugs, signal }) {
      if (slugs.length === 0) return [];
      return request(signal, LIST_TIMEOUT_MS, settings.apiKey, async (bound) => {
        const composio = await load();
        const items = await composio.toolkits.getMany([...slugs], undefined, { signal: bound });
        return items.map((item) => ({ slug: item.slug, name: item.name, logo: item.meta.logo ?? null }));
      });
    },

    async listTools({ toolkit, limit, signal }) {
      return request(signal, LIST_TIMEOUT_MS, settings.apiKey, async (bound) => {
        const composio = await load();
        // Page by page through the API client: the SDK's getRawComposioTools reads one page only. Its
        // filters as it sends them (toolkit, versions), no "important" filter, and its one change to a
        // listed tool: an empty parameter schema counts as none.
        const paged = pagedToolList(composio);
        if (!paged) {
          // An SDK without the client this relies on: one page, as before, and said when it is full.
          const page = await composio.tools.getRawComposioTools({ toolkits: [toolkit], limit: Math.min(limit, TOOL_PAGE_SIZE) }, undefined, { signal: bound });
          const tools = page.map((tool) => ({
            slug: tool.slug,
            name: tool.name,
            description: tool.description,
            inputParameters: tool.inputParameters as Record<string, unknown> | undefined,
            tags: tool.tags,
            toolkitSlug: tool.toolkit?.slug,
          }));
          return { tools, complete: tools.length < Math.min(limit, TOOL_PAGE_SIZE) };
        }
        const tools: ComposioRawTool[] = [];
        let cursor: string | undefined;
        for (let page = 0; tools.length < limit && page < MAX_TOOL_PAGES; page += 1) {
          const result = await paged.list(
            {
              toolkit_slug: toolkit,
              limit: Math.min(TOOL_PAGE_SIZE, limit - tools.length),
              ...(paged.toolkitVersions !== undefined ? { toolkit_versions: paged.toolkitVersions } : {}),
              ...(cursor ? { cursor } : {}),
            },
            { signal: bound },
          );
          for (const tool of result.items) {
            const parameters = tool.input_parameters as Record<string, unknown> | null | undefined;
            tools.push({
              slug: tool.slug,
              name: tool.name,
              description: tool.description,
              inputParameters: parameters && Object.keys(parameters).length > 0 ? parameters : undefined,
              tags: tool.tags,
              toolkitSlug: tool.toolkit?.slug,
            });
          }
          cursor = result.next_cursor ?? undefined;
          if (!cursor) return { tools, complete: true };
        }
        return { tools: tools.slice(0, limit), complete: false };
      });
    },

    async executeTool({ slug, userId, connectedAccountId, args, signal }) {
      return request(signal, CALL_TIMEOUT_MS, settings.apiKey, async (bound) => {
        const composio = await load();
        // The listing the model saw is the latest; an approved call is bound to the connection's revision.
        const result = await composio.tools.execute(
          slug,
          { userId, connectedAccountId, arguments: args, dangerouslySkipVersionCheck: true },
          { signal: bound },
        );
        return { data: result.data, error: result.error, successful: result.successful };
      });
    },
  };
}

export interface ComposioConnectionConfig {
  id: string;
  toolkit: string;
  revision: number;
  connectedAccountId: string;
  /** The tools this bot may use, by Composio's slugs; null: every tool of the toolkit. */
  allowedTools: readonly string[] | null;
}

export interface ComposioDroppedTool {
  connectionId: string;
  /** The connection's revision when it was listed. */
  revision: number;
  tool: string | null;
  reason: "meta_tool" | "wrong_toolkit" | "invalid_name" | "duplicate_name" | "tool_limit" | "invalid_schema";
}

export interface ComposioConnectorOptions {
  client: Pick<ComposioClient, "listTools" | "executeTool">;
  apiKey: string;
  toolkits: ReadonlySet<string>;
  /** The connections one bot of one user may use now. The only way to an account. */
  connections: { list(scope: { userId: string; botId: string }): Promise<ComposioConnectionConfig[]> };
  /** ActionGateway.redeem: called with the permit before a call leaves. */
  redeem(permit: ActionPermit): void;
  /** A request to Composio failed while listing a connection's tools or running one; the caller logs it. */
  onRequestFailed(failure: { operation: "list" | "execute"; connectionId: string; toolkit: string; error: unknown }): void;
  onToolDropped(dropped: ComposioDroppedTool): void;
  cache?: McpToolCache;
  /** Whether a tool's input schema is usable; one that is not is never offered. */
  acceptsInputSchema(schema: Record<string, unknown>): boolean;
}

/**
 * A tool's name for the model, policy and audit: `composio__<toolkit>__<slug>`, or when that is over 64
 * characters, the start of the slug, "_" and the first 6 hex digits of the full name's SHA-256. The same
 * tool always gets the same name. Two tools may still meet on one (a slug can spell another's short name):
 * discovery then drops them all. The target of an approval also holds the slug, since a name may come to
 * mean another tool from one listing to the next.
 */
export function composioToolName(toolkit: string, slug: string): string {
  const prefix = `composio__${toolkit}__`;
  const full = `${prefix}${slug}`;
  if (full.length <= MAX_NAMESPACED_NAME_LENGTH) return full;
  const hash = createHash("sha256").update(full).digest("hex").slice(0, NAME_HASH_LENGTH);
  const room = MAX_NAMESPACED_NAME_LENGTH - prefix.length - hash.length - 1;
  return `${prefix}${slug.slice(0, room).replace(/_+$/, "")}_${hash}`;
}

const allowedFor = (connection: ComposioConnectionConfig, slug: string) => connection.allowedTools === null || connection.allowedTools.includes(slug);

/** Read-only only on Composio's word, and only when nothing it says about the tool contradicts that. */
function isReadOnly(tags: readonly string[] | undefined): boolean {
  return tags !== undefined && tags.includes(READ_ONLY_HINT) && !tags.some((tag) => WRITE_HINTS.includes(tag));
}

/** Composio as a ConnectorProvider: what it sends is data, and decides no routing and no policy. */
export function createComposioConnector(options: ComposioConnectorOptions): ConnectorProvider {
  const redactFor = (connectedAccountId: string): Redact => {
    const key = createRedact({ value: options.apiKey });
    const account = createRedact({ value: connectedAccountId });
    return (value) => account(key(value));
  };

  const list = async (connection: ComposioConnectionConfig, context: ConnectorContext): Promise<ConnectorTool[]> => {
    const { tools: raw, complete } = await options.client.listTools({ toolkit: connection.toolkit, limit: MAX_TOOLS_PER_TOOLKIT, signal: context.signal });
    const redact = redactFor(connection.connectedAccountId);
    const drop = (tool: string | null, reason: ComposioDroppedTool["reason"]) =>
      options.onToolDropped({ connectionId: connection.id, revision: connection.revision, tool: tool === null ? null : reportedName(redact(tool)), reason });
    const named = raw.filter((tool) => {
      if (META_TOOL_SLUG.test(tool.slug)) drop(tool.slug, "meta_tool");
      else if (tool.toolkitSlug?.toLowerCase() !== connection.toolkit) drop(tool.slug, "wrong_toolkit");
      else if (!TOOL_SLUG.test(tool.slug) || tool.slug.length > MAX_TOOL_SLUG_LENGTH || redact(tool.slug) !== tool.slug) drop(tool.slug, "invalid_name");
      else return true;
      return false;
    });
    // A name means one tool or none. Keeping one would let the listing's order decide which tool a rule
    // or an approval on that name reaches, so every tool claiming it goes, whatever else is wrong with it.
    const claims = new Map<string, number>();
    for (const tool of named) {
      const name = composioToolName(connection.toolkit, tool.slug);
      claims.set(name, (claims.get(name) ?? 0) + 1);
    }
    const tools: ConnectorTool[] = [];
    for (const tool of named) {
      const name = composioToolName(connection.toolkit, tool.slug);
      if (claims.get(name)! > 1) {
        drop(tool.slug, "duplicate_name");
        continue;
      }
      const inputSchema = tool.inputParameters === undefined ? undefined : redact(tool.inputParameters);
      if (inputSchema === undefined || !options.acceptsInputSchema(inputSchema)) {
        drop(tool.slug, "invalid_schema");
        continue;
      }
      tools.push({
        name,
        description: untrustedDescription(redact(tool.description ?? tool.name)),
        inputSchema,
        readOnly: isReadOnly(tool.tags),
        route: { connectorId: CONNECTOR_ID, resourceId: connection.id, resourceRevision: connection.revision, toolName: tool.slug, catalogGroup: connection.toolkit },
      });
    }
    // Read to the limit and stopped there: the rest of the toolkit is left out.
    if (!complete) drop(null, "tool_limit");
    return tools;
  };

  return {
    async discoverTools(context) {
      const connections = await options.connections.list({ userId: context.userId, botId: context.botId });
      const groups = await Promise.all(
        connections
          .filter((connection) => options.toolkits.has(connection.toolkit))
          .map(async (connection) => {
            try {
              const key = { userId: context.userId, serverId: connection.id, revision: connection.revision };
              let tools = options.cache?.get(key);
              if (!tools) {
                tools = await list(connection, context);
                options.cache?.set(key, tools);
              }
              // The grant is the bot's and the cache the user's: applied after, never stored.
              return tools.filter((tool) => allowedFor(connection, tool.route!.toolName));
            } catch (error) {
              context.signal.throwIfAborted();
              options.onRequestFailed({ operation: "list", connectionId: connection.id, toolkit: connection.toolkit, error });
              return [];
            }
          }),
      );
      return groups.flat();
    },

    async execute(call: ConnectorCall, permit: ActionPermit, context: ConnectorContext): Promise<ConnectorResult> {
      options.redeem(permit);
      const route = call.route;
      if (route?.connectorId !== CONNECTOR_ID) return { ok: false, refused: true, message: "composio route required" };
      const connections = await options.connections.list({ userId: context.userId, botId: context.botId });
      const connection = connections.find((candidate) => candidate.id === route.resourceId && candidate.revision === route.resourceRevision);
      // As it is now; the name the gateway decided on must be the tool that runs.
      if (
        !connection ||
        !options.toolkits.has(connection.toolkit) ||
        META_TOOL_SLUG.test(route.toolName) ||
        !allowedFor(connection, route.toolName) ||
        call.tool !== composioToolName(connection.toolkit, route.toolName)
      ) {
        return { ok: false, refused: true, message: "composio tool is not available" };
      }
      try {
        const result = await options.client.executeTool({
          slug: route.toolName,
          userId: context.userId,
          connectedAccountId: connection.connectedAccountId,
          args: call.args,
          signal: context.signal,
        });
        // A tool's own error is a result the model may act on; Composio's log id is left out. The slug
        // comes first, so it survives a cut result: the name alone may be a shortened one.
        return { ok: true, data: redactFor(connection.connectedAccountId)({ tool: route.toolName, ...result }) };
      } catch (error) {
        context.signal.throwIfAborted();
        options.onRequestFailed({ operation: "execute", connectionId: connection.id, toolkit: connection.toolkit, error });
        if (!(error instanceof ComposioRequestError)) return { ok: false, message: "composio call failed: invalid_response" };
        // Composio's own reply is what the bot can act on; redacted whole before the cut, so no part is left at the edge.
        const answer = error.answer === undefined ? undefined
          : Array.from(redactFor(connection.connectedAccountId)(error.answer)).slice(0, ANSWER_MAX_CHARS).join("");
        return { ok: false, message: `composio call failed: ${answer ?? error.failure}` };
      }
    },
  };
}
