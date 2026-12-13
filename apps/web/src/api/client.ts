// Also typechecked from packages/testkit (via runtime/history-adapter.ts), whose tsconfig has no
// vite types of its own.
/// <reference path="../vite-env.d.ts" />
// HeadersInit requires the DOM library when this file is typechecked through packages/testkit.
/// <reference lib="dom" />

// ---------------------------------------------------------------------------
// JSON API transport configuration
// ---------------------------------------------------------------------------

/**
 * Provides headers that every request should carry (e.g. authorization). Called once per request;
 * the returned headers are merged with per-call headers (per-call wins on collision).
 */
export type HeaderProvider = () => HeadersInit | Promise<HeadersInit>;

/** The subset of the global `fetch` signature that the transport needs. */
export type FetchFn = (input: string | Request | URL, init?: RequestInit) => Promise<Response>;

/**
 * All knobs a consumer or a future client-sdk can set. Every field is optional — the defaults
 * reproduce the browser-relative URLs and the session cookie of the web app.
 */
export interface ApiClientConfig {
  /** Base URL prepended to every relative path.  Default: `""` (browser-relative). */
  baseUrl?: string;
  /** Origin used to resolve public absolute URLs; supplied by the app at startup. */
  origin?: string;
  /** The `fetch` implementation to use.  Default: the global `fetch`. */
  fetch?: FetchFn;
  /** Default headers merged into every request.  Per-call headers win on collision. */
  defaultHeaders?: HeadersInit;
  /**
   * Async header provider called once per request (e.g. to attach a token that may need
   * refreshing).  Its headers are merged after `defaultHeaders` and before per-call headers.
   */
  headerProvider?: HeaderProvider;
}

// ---------------------------------------------------------------------------
// Singleton configuration — web sets this once at startup; tests replace it.
// ---------------------------------------------------------------------------

let _config: ApiClientConfig = {};

/** Replace the active configuration.  Returns the previous one so tests can restore it. */
export function configureApiClient(config: ApiClientConfig): ApiClientConfig {
  const previous = _config;
  _config = config;
  return previous;
}

/** Return the live active configuration as a read-only view. */
export function getApiClientConfig(): Readonly<ApiClientConfig> {
  return _config;
}

// ---------------------------------------------------------------------------
// URL resolution
// ---------------------------------------------------------------------------

/**
 * Joins a base URL with a path.
 *
 * - `""` + `/api/bots`           → `/api/bots`           (browser-relative, current default)
 * - `"https://api.example.com"` + `/api/bots` → `https://api.example.com/api/bots`
 * - `"https://api.example.com/"` + `/api/bots` → `https://api.example.com/api/bots`
 * - `"/prefix"` + `/api/bots`   → `/prefix/api/bots`    (relative with prefix)
 *
 * Query strings on `path` are preserved.
 */
export function resolveUrl(base: string, path: string): string {
  if (base === "") return path;
  // Remove trailing slash from base to avoid double slash when path starts with `/`.
  const normalizedBase = base.endsWith("/") ? base.slice(0, -1) : base;
  // Ensure path starts with `/` so the join is always `base + / + rest`.
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${normalizedBase}${normalizedPath}`;
}

// ---------------------------------------------------------------------------
// Header merging
// ---------------------------------------------------------------------------

/**
 * Merges headers from multiple sources in priority order (last wins).
 * Each source can be any `HeadersInit` form: `Headers`, plain object, or `[key, value][]`.
 */
function mergeHeaders(...sources: (HeadersInit | undefined)[]): Headers {
  const merged = new Headers();
  for (const source of sources) {
    if (source === undefined) continue;
    // new Headers() accepts every HeadersInit form; iterating entries covers all.
    const h = new Headers(source);
    h.forEach((value, key) => merged.set(key, value));
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Session: the browser's HttpOnly cookie authenticates; a 401 means "sign in".
// ---------------------------------------------------------------------------

type UnauthorizedListener = () => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

/**
 * Called whenever the server answers 401 (no session, or it ended: sign-out elsewhere, revoked,
 * expired). The app's auth gate listens and shows the sign-in page. Returns the unsubscribe.
 */
export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
}

// ---------------------------------------------------------------------------
// Core transport
// ---------------------------------------------------------------------------

/**
 * Low-level fetch through the configured transport.  Every request goes through this function,
 * including non-JSON calls (SSE streams, blob downloads, DELETE with no body).
 *
 * The session cookie goes with every same-origin request (`credentials: "same-origin"`, unless
 * the call says otherwise); nothing in the request names the user. A 401 notifies onUnauthorized.
 *
 * Header merge order (last wins on collision):
 * 1. `config.defaultHeaders`
 * 2. `config.headerProvider()` (when configured)
 * 3. per-call `init.headers`
 */
export async function apiFetch(
  input: string | Request | URL,
  init?: RequestInit,
  transport?: FetchFn,
): Promise<Response> {
  const config = _config;
  const fetchImpl = config.fetch ?? transport ?? fetch;

  // Resolve relative string paths only; absolute and non-string inputs pass through unchanged.
  const isAbsoluteString = typeof input === "string"
    && (/^[a-z][a-z\d+.-]*:/i.test(input) || input.startsWith("//"));
  const resolvedInput = typeof input === "string" && !isAbsoluteString
    ? resolveUrl(config.baseUrl ?? "", input)
    : input;

  const headers = mergeHeaders(
    config.defaultHeaders,
    config.headerProvider ? await config.headerProvider() : undefined,
    init?.headers,
  );

  const response = await fetchImpl(resolvedInput, { ...init, credentials: init?.credentials ?? "same-origin", headers });
  if (response.status === 401) for (const listener of unauthorizedListeners) listener();
  return response;
}

// ---------------------------------------------------------------------------
// ApiError
// ---------------------------------------------------------------------------

/** A non-2xx answer of a JSON endpoint, with its parsed body (null when it is not JSON). */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

// ---------------------------------------------------------------------------
// JSON convenience
// ---------------------------------------------------------------------------

async function okResponse(path: string, init?: RequestInit): Promise<Response> {
  const response = await apiFetch(path, init);
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    throw new ApiError(`${init?.method ?? "GET"} ${path} failed: ${response.status}`, response.status, body);
  }
  return response;
}

/** apiFetch for JSON endpoints: throws ApiError on a non-2xx status and returns the parsed body. */
export async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  return (await (await okResponse(path, init)).json()) as T;
}

/** apiJson for an endpoint that answers with no body (204). */
export async function apiNoContent(path: string, init?: RequestInit): Promise<void> {
  await okResponse(path, init);
}
