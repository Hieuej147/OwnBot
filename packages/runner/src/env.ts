import type { EventPipelineConfig } from "./executor/event-pipeline.ts";
import { ComposioToolkitSlugSchema, HTTP_HEADER_NAME, RESERVED_CREDENTIAL_HEADERS, parseComputerSessionLimit, parseSandboxIdleMs, parseEgressCeiling } from "@ownbot/contracts";
import { parseToolResultRetention } from "./tools/tool-result-recovery.ts";
import { type ComposioSettings, type McpSettings, type SandboxSettings, checkRemoteAgentEndpoint, readArtifactSettings, parseAllowedOrigins, parseMessagingSettings, readMemoryEmbeddingSettings, readSandboxSettings } from "@ownbot/adapters";

function read(name: string): string | undefined {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

/** An integer setting: `fallback` when unset or empty; throws when it is not an integer >= `min`. */
function integerSetting(source: Record<string, string | undefined>, name: string, fallback: number, min: number): number {
  const raw = source[name]?.trim();
  if (!raw) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${name} must be an integer >= ${min}, got "${raw}"`);
  }
  return value;
}

/**
 * The event pipeline settings: EVENT_CHECKPOINT_MS (default 2000; 0 writes batches only with a
 * boundary), EVENT_BATCH_MAX_BYTES (default 64 KiB) and EVENT_BATCH_MAX_FRAMES (default 512).
 */
export function parseEventPipelineConfig(source: Record<string, string | undefined>): EventPipelineConfig {
  return {
    checkpointMs: integerSetting(source, "EVENT_CHECKPOINT_MS", 2000, 0),
    batchMaxBytes: integerSetting(source, "EVENT_BATCH_MAX_BYTES", 64 * 1024, 1),
    batchMaxFrames: integerSetting(source, "EVENT_BATCH_MAX_FRAMES", 512, 1),
  };
}

export interface RunLimits {
  /** A run still playing this long after it started is stopped and fails "timeout". */
  maxDurationMs: number;
  /** A run silent for this long outside a human wait fails "timeout". */
  idleTimeoutMs: number;
  /** On SIGTERM/SIGINT, how long the stopped runs get to write their terminal. */
  shutdownGraceMs: number;
}

export function parseRunLimits(source: Record<string, string | undefined>): RunLimits {
  return {
    maxDurationMs: integerSetting(source, "RUN_MAX_DURATION_MS", 14_400_000, 1000),
    idleTimeoutMs: integerSetting(source, "RUN_IDLE_TIMEOUT_MS", 1_800_000, 1000),
    shutdownGraceMs: integerSetting(source, "SHUTDOWN_GRACE_MS", 10_000, 0),
  };
}

export function parseRoutineSettings(source: Record<string, string | undefined>): { minIntervalMinutes: number; maxConcurrent: number } {
  return {
    minIntervalMinutes: integerSetting(source, "ROUTINE_MIN_INTERVAL_MINUTES", 1, 1),
    maxConcurrent: integerSetting(source, "ROUTINE_MAX_CONCURRENT", 8, 1),
  };
}

/** A header the operator sends to one remote agent origin; the value never leaves the server otherwise. */
export interface RemoteAgentCredential {
  header: string;
  value: string;
}

/** A key a person entered. Authorization needs a scheme, so a token without one is sent as a bearer token. */
export function enteredCredential({ header, value }: RemoteAgentCredential): RemoteAgentCredential {
  return { header, value: header.toLowerCase() === "authorization" && !/\s/.test(value) ? `Bearer ${value}` : value };
}

/** The origin allowlist and transport limits for remote AG-UI requests. */
export interface RemoteAgentSettings {
  /** Origins that may use plain http or resolve to private or loopback addresses (REMOTE_AGENT_PRIVATE_ORIGINS). */
  privateOrigins: ReadonlySet<string>;
  /** By origin (REMOTE_AGENT_CREDENTIALS). */
  credentials: ReadonlyMap<string, RemoteAgentCredential>;
  connectTimeoutMs: number;
  idleTimeoutMs: number;
  /** Largest SSE event the remote may send. */
  maxEventBytes: number;
  /** Most bytes one dial may read. */
  maxRunBytes: number;
  maxToolRounds: number;
  compactBytes: number;
}

const remoteDataKinds = ["memory", "skills", "attachments"] as const;
export type RemoteDataKind = (typeof remoteDataKinds)[number];

/** The owner shares these data kinds with a valid endpoint. */
const allRemoteData: ReadonlySet<RemoteDataKind> = new Set(remoteDataKinds);

export function checkRemoteEndpoint(settings: Pick<RemoteAgentSettings, "privateOrigins">, endpoint: string | null) {
  return endpoint === null ? null : checkRemoteAgentEndpoint(endpoint, settings.privateOrigins);
}

/** The data a remote bot receives: all of it when its endpoint passes the checks, else none. */
export function remoteDataAt(settings: RemoteAgentSettings, endpoint: string | null) {
  return checkRemoteEndpoint(settings, endpoint)?.ok ? allRemoteData : undefined;
}

/** REMOTE_AGENT_CREDENTIALS: JSON {origin: {header, value}}. Errors never quote a value. */
function parseCredentials(raw: string | undefined): ReadonlyMap<string, RemoteAgentCredential> {
  const credentials = new Map<string, RemoteAgentCredential>();
  if (!raw?.trim()) return credentials;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("REMOTE_AGENT_CREDENTIALS must be a JSON object");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("REMOTE_AGENT_CREDENTIALS must be a JSON object");
  }
  for (const [key, entry] of Object.entries(parsed)) {
    const origin = [...parseAllowedOrigins(key, "REMOTE_AGENT_CREDENTIALS")][0];
    if (!origin) throw new Error(`REMOTE_AGENT_CREDENTIALS: "${key}" is not an http(s) origin`);
    const { header, value, ...rest } = (entry ?? {}) as Record<string, unknown>;
    if (
      Object.keys(rest).length > 0 ||
      typeof header !== "string" ||
      !HTTP_HEADER_NAME.test(header) ||
      RESERVED_CREDENTIAL_HEADERS.has(header.toLowerCase()) ||
      typeof value !== "string" ||
      value.length === 0 ||
      /[\r\n\0]/.test(value)
    ) {
      throw new Error(`REMOTE_AGENT_CREDENTIALS: the entry for "${origin}" must be {header, value} with a header OwnBot does not set itself`);
    }
    credentials.set(origin, { header, value });
  }
  return credentials;
}

/**
 * REMOTE_AGENT_PRIVATE_ORIGINS, REMOTE_AGENT_CREDENTIALS and the dial limits: REMOTE_AGENT_CONNECT_TIMEOUT_MS (default
 * 10 s), REMOTE_AGENT_IDLE_TIMEOUT_MS (2 min), REMOTE_AGENT_MAX_EVENT_BYTES (1 MiB),
 * REMOTE_AGENT_MAX_RUN_BYTES (16 MiB). Throws on any malformed value, so the server does not start.
 */
export function parseRemoteAgentSettings(source: Record<string, string | undefined>): RemoteAgentSettings {
  const privateOrigins = parseAllowedOrigins(source.REMOTE_AGENT_PRIVATE_ORIGINS, "REMOTE_AGENT_PRIVATE_ORIGINS");
  const maxEventBytes = integerSetting(source, "REMOTE_AGENT_MAX_EVENT_BYTES", 1024 * 1024, 1024);
  return {
    privateOrigins,
    credentials: parseCredentials(source.REMOTE_AGENT_CREDENTIALS),
    connectTimeoutMs: integerSetting(source, "REMOTE_AGENT_CONNECT_TIMEOUT_MS", 10_000, 1),
    idleTimeoutMs: integerSetting(source, "REMOTE_AGENT_IDLE_TIMEOUT_MS", 120_000, 1),
    maxEventBytes,
    maxRunBytes: integerSetting(source, "REMOTE_AGENT_MAX_RUN_BYTES", 16 * 1024 * 1024, maxEventBytes),
    maxToolRounds: integerSetting(source, "REMOTE_AGENT_MAX_TOOL_ROUNDS", 100, 1),
    compactBytes: integerSetting(source, "REMOTE_AGENT_COMPACT_BYTES", 400_000, 0),
  };
}

/**
 * MCP_PRIVATE_ORIGINS must be a subset of MCP_ORIGINS. No origins are allowed by default.
 * A malformed value stops startup. So does a
 * leftover MCP_CREDENTIALS: starting without it would call those servers with no credential. Its
 * empty form, as older .env.example files had it, holds nothing to move.
 */
export function parseMcpSettings(source: Record<string, string | undefined>): McpSettings {
  if (source.MCP_CREDENTIALS?.trim()) {
    throw new Error(
      "MCP_CREDENTIALS is no longer supported: remove it, store each credential with POST /api/secrets, and set secretId and secretHeader on the MCP server",
    );
  }
  const origins = parseAllowedOrigins(source.MCP_ORIGINS, "MCP_ORIGINS");
  const privateOrigins = parseAllowedOrigins(source.MCP_PRIVATE_ORIGINS, "MCP_PRIVATE_ORIGINS");
  for (const origin of privateOrigins) {
    if (!origins.has(origin)) throw new Error(`MCP_PRIVATE_ORIGINS: "${origin}" is not in MCP_ORIGINS`);
  }
  return { origins, privateOrigins };
}

const COMPOSIO_DEFAULT_BASE_URL = "https://backend.composio.dev";
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

/** The one origin in `raw`: a single entry, no path, query or credentials. Errors say what, never a key. */
function singleOrigin(raw: string, name: string): URL {
  const origins = [...parseAllowedOrigins(raw, name)];
  if (origins.length !== 1) throw new Error(`${name} must be one origin`);
  return new URL(origins[0]!);
}

/**
 * COMPOSIO_API_KEY turns Composio on, and needs COMPOSIO_TOOLKITS. COMPOSIO_CONNECT_MODE is "reconcile"
 * (no public origin, no callback) or "verifier", which needs COMPOSIO_PUBLIC_ORIGIN (https: the
 * state cookie is Secure and Composio requires it of a verifier). Unset, it is verifier when a public
 * origin is set (a setup from before the mode existed) and reconcile otherwise; a public origin with an
 * explicit reconcile is
 * refused, as it would look used and be ignored. COMPOSIO_BASE_URL is https, or http on loopback only,
 * as the SDK requires of a credential. Without a key nothing else may be set: a half-done configuration
 * would look on and be off. Throws on any bad value, so the server does not start.
 */
export function parseComposioSettings(source: Record<string, string | undefined>): ComposioSettings | undefined {
  const apiKey = source.COMPOSIO_API_KEY?.trim();
  const baseUrl = source.COMPOSIO_BASE_URL?.trim();
  const toolkits = source.COMPOSIO_TOOLKITS?.trim();
  const publicOrigin = source.COMPOSIO_PUBLIC_ORIGIN?.trim();
  const mode = source.COMPOSIO_CONNECT_MODE?.trim();
  if (!apiKey) {
    if (baseUrl || toolkits || publicOrigin || mode) {
      throw new Error("COMPOSIO_BASE_URL, COMPOSIO_TOOLKITS, COMPOSIO_CONNECT_MODE and COMPOSIO_PUBLIC_ORIGIN need COMPOSIO_API_KEY");
    }
    return undefined;
  }
  if (/\s/.test(apiKey)) throw new Error("COMPOSIO_API_KEY must not contain whitespace");
  if (!toolkits) throw new Error("COMPOSIO_TOOLKITS is required with COMPOSIO_API_KEY");
  // Unset: verifier when a public origin is configured (a setup made before the mode existed), else reconcile.
  const connectMode = mode || (publicOrigin ? "verifier" : "reconcile");
  if (connectMode !== "reconcile" && connectMode !== "verifier") throw new Error(`COMPOSIO_CONNECT_MODE must be "reconcile" or "verifier", got "${connectMode}"`);
  if (connectMode === "verifier" && !publicOrigin) throw new Error("COMPOSIO_PUBLIC_ORIGIN is required with COMPOSIO_CONNECT_MODE=verifier");
  if (connectMode === "reconcile" && publicOrigin) throw new Error("COMPOSIO_PUBLIC_ORIGIN is used only with COMPOSIO_CONNECT_MODE=verifier");
  const allowed = new Set<string>();
  for (const toolkit of toolkits.split(",").map((part) => part.trim())) {
    if (!ComposioToolkitSlugSchema.safeParse(toolkit).success) throw new Error(`COMPOSIO_TOOLKITS: "${toolkit}" is not a toolkit OwnBot can use`);
    allowed.add(toolkit);
  }
  const base = singleOrigin(baseUrl || COMPOSIO_DEFAULT_BASE_URL, "COMPOSIO_BASE_URL");
  if (base.protocol !== "https:" && !LOOPBACK_HOST.test(base.hostname)) throw new Error("COMPOSIO_BASE_URL must use https");
  const common = { apiKey, baseUrl: base.origin, toolkits: allowed };
  if (connectMode === "reconcile") return { ...common, connectMode };
  const origin = singleOrigin(publicOrigin!, "COMPOSIO_PUBLIC_ORIGIN");
  if (origin.protocol !== "https:") throw new Error("COMPOSIO_PUBLIC_ORIGIN must use https");
  return { ...common, connectMode, publicOrigin: origin.origin };
}

const SECRETS_KEY_MIN_LENGTH = 32;

/**
 * OWNBOT_SECRETS_KEY: a passphrase, used as given; blank is unset (rakazo core secrets-guard.ts:40-52).
 * It can never be changed, so a short one is refused (the rule of secrets-guard.ts:78). The error never
 * quotes the value.
 */
export function parseSecretsKey(source: Record<string, string | undefined>): string | undefined {
  const value = source.OWNBOT_SECRETS_KEY;
  const length = value?.trim().length ?? 0;
  if (length === 0) return undefined;
  if (length < SECRETS_KEY_MIN_LENGTH) {
    throw new Error(`OWNBOT_SECRETS_KEY must be at least ${SECRETS_KEY_MIN_LENGTH} characters (openssl rand -base64 32)`);
  }
  return value;
}

/** What one run may write, whatever its runtime sends (the executor's frame gate). */
export interface FrameGateLimits {
  maxMessages: number;
  maxToolCalls: number;
  maxSubagents: number;
}

/** RUN_MAX_MESSAGES (default 2000), RUN_MAX_TOOL_CALLS (1000) and RUN_MAX_SUBAGENTS (64), each at least 1. */
export function parseFrameGateLimits(source: Record<string, string | undefined>): FrameGateLimits {
  return {
    maxMessages: integerSetting(source, "RUN_MAX_MESSAGES", 2000, 1),
    maxToolCalls: integerSetting(source, "RUN_MAX_TOOL_CALLS", 1000, 1),
    maxSubagents: integerSetting(source, "RUN_MAX_SUBAGENTS", 64, 1),
  };
}

export interface ThreadTitleSettings {
  /** Whether a title is generated after a thread's first run (THREAD_TITLES, default on). */
  enabled: boolean;
  /** The model that writes titles (THREAD_TITLE_MODEL); absent uses the bot's model. */
  model?: string;
}

/** THREAD_TITLES ("on" | "off", default on) and THREAD_TITLE_MODEL; any other THREAD_TITLES throws. */
export function parseThreadTitleSettings(source: Record<string, string | undefined>): ThreadTitleSettings {
  const raw = source.THREAD_TITLES?.trim().toLowerCase();
  if (raw && raw !== "on" && raw !== "off") {
    throw new Error(`THREAD_TITLES must be "on" or "off", got "${source.THREAD_TITLES}"`);
  }
  const model = source.THREAD_TITLE_MODEL?.trim();
  return { enabled: raw !== "off", ...(model ? { model } : {}) };
}

/**
 * Sandbox settings include SANDBOX_PROVIDER (off by default), the deployment namespace of owner
 * keys, and the operator's network ceiling SANDBOX_EGRESS_ALLOWED_HOSTS (empty: no bot reaches anything).
 */
export function parseSandboxSettings(source: Record<string, string | undefined>): SandboxSettings & { deployment: string; egressCeiling: ReadonlySet<string>; computerMode: "private" | "team"; cliLimit: number; idleMs: number } {
  const deployment = source.SANDBOX_DEPLOYMENT?.trim() || "dev";
  if (!/^[a-z0-9-]{1,24}$/.test(deployment)) throw new Error("SANDBOX_DEPLOYMENT must match [a-z0-9-]{1,24}");
  const computerMode = source.SANDBOX_COMPUTER_MODE?.trim() || "private";
  if (computerMode !== "private" && computerMode !== "team") throw new Error("SANDBOX_COMPUTER_MODE must be private or team");
  const sandbox = readSandboxSettings(source);
  return { ...sandbox, deployment, computerMode, cliLimit: parseComputerSessionLimit(source.SANDBOX_MAX_SESSIONS),
    idleMs: parseSandboxIdleMs(source.SANDBOX_IDLE_MINUTES),
    egressCeiling: parseEgressCeiling(source.SANDBOX_EGRESS_ALLOWED_HOSTS) };
}

function publicAppUrl(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  let url: URL; try { url = new URL(raw); } catch { throw new Error("OWNBOT_PUBLIC_URL is invalid"); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("OWNBOT_PUBLIC_URL is invalid");
  return url.href;
}

export const env = {
  artifacts: readArtifactSettings(process.env),
  memoryEmbeddings: readMemoryEmbeddingSettings(process.env),
  port: Number(read("PORT") ?? 3000),
  eventPipeline: parseEventPipelineConfig(process.env),
  /** How long a tool approval waits for an answer (APPROVAL_TTL_HOURS, default 24). */
  approvalTtlHours: integerSetting(process.env, "APPROVAL_TTL_HOURS", 24, 1),
  runLimits: parseRunLimits(process.env),
  maxInteractiveRuns: integerSetting(process.env, "RUN_MAX_INTERACTIVE", 64, 1),
  /** Shortened tool results kept for read_tool_result (TOOL_RESULT_*): checked here so a bad value fails at start. */
  toolResults: parseToolResultRetention(process.env),
  routines: parseRoutineSettings(process.env),
  messaging: parseMessagingSettings(process.env),
  publicUrl: publicAppUrl(read("OWNBOT_PUBLIC_URL")),
  threadTitles: parseThreadTitleSettings(process.env),
  /** Where bots' remote agent endpoints may be and how they are dialled (REMOTE_AGENT_*); none allowed by default. */
  remoteAgents: parseRemoteAgentSettings(process.env),
  /** Where MCP servers may be (MCP_*); none allowed by default. */
  mcp: parseMcpSettings(process.env),
  /** Composio (COMPOSIO_*); off unless COMPOSIO_API_KEY is set. */
  composio: parseComposioSettings(process.env),
  /** The sandbox (SANDBOX_*); off unless SANDBOX_PROVIDER is docker, kubernetes or fake. */
  sandbox: parseSandboxSettings(process.env),
  /** The passphrase of users' secrets (OWNBOT_SECRETS_KEY); checked against the database at start. */
  secretsKey: parseSecretsKey(process.env),
  frameGate: parseFrameGateLimits(process.env),
};

export type Env = typeof env;
