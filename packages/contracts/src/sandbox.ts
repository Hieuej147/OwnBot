import { GatewayModelIdSchema, ModelGatewayModeSchema, ModelGatewayProviderSchema, PiGatewayBackendSchema } from "./providers.ts";
import { PersonalProviderHomeSchema } from "./personal-providers.ts";
import { z } from "zod";
import { VisualMediaKindSchema, VISUAL_MEDIA_LIMITS, visualMediaUrl } from "./visual-media.ts";
import { ARTIFACT_MAX_BYTES, ATTACHMENTS_MAX_COUNT } from "./artifacts.ts";
import { HTML_RENDER_ARGUMENT_MAX_BYTES, UI_SHOW_ARGUMENT_MAX_BYTES } from "./a2ui.ts";
import { BOT_MESSAGE_MAX_ARGUMENT_BYTES } from "./bot-messaging.ts";
import { OWNBOT_TOOL_NAMESPACES } from "./tool-catalog.ts";
import { BOT_SKILLS_LIMIT, NativeSkillSnapshotSchema, SKILL_MAX_BYTES, SKILL_PACKAGE_MAX_BYTES, SKILL_PACKAGE_MAX_FILES, SKILL_PROVIDER_RESPONSE_MAX_BYTES, SKILL_TOOL_ARGUMENT_MAX_BYTES } from "./skills.ts";
export { SANDBOX_TOOLS, type SandboxToolName } from "./tool-catalog.ts";

/**
 * The sandbox wire contracts: the built-in tools' inputs,
 * the agent-computer's HTTP API (worker → computer) and the supervisor's four verbs (worker →
 * supervisor). Internal control channels only; nothing here is a public route. Pure (no node
 * APIs): both sides compute the authority signature over `authorityPayload` themselves.
 */

/** Largest command, in UTF-8 bytes. */
export const SANDBOX_COMMAND_MAX_BYTES = 1024 * 1024;
export const SANDBOX_TIMEOUT_MIN_MS = 1_000;
export const SANDBOX_TIMEOUT_MAX_MS = 120_000;
export const SANDBOX_TIMEOUT_DEFAULT_MS = 120_000;
export const SANDBOX_JOB_TIMEOUT_MAX_MS = 5 * 60_000;
/** Largest content write_file writes, in UTF-8 bytes. */
export const SANDBOX_WRITE_MAX_BYTES = 1024 * 1024;
/** Largest text read_file returns, in UTF-8 bytes. */
export const SANDBOX_READ_MAX_BYTES = 64 * 1024;
export const SANDBOX_LIST_MAX_ENTRIES = 500;
export const SANDBOX_LIST_MAX_DEPTH = 32;
export const SANDBOX_PATH_MAX_BYTES = 1024;
/** Largest output of one command kept (stdout and stderr together), in UTF-8 bytes. */
export const SANDBOX_OUTPUT_MAX_BYTES = 64 * 1024;
/** Largest data of one NDJSON frame of /exec, in UTF-8 bytes. */
export const SANDBOX_FRAME_MAX_BYTES = 8 * 1024;
/** Largest request body the computer accepts. */
export const SANDBOX_BODY_MAX_BYTES = Math.max(SANDBOX_COMMAND_MAX_BYTES, SANDBOX_WRITE_MAX_BYTES) * 6 + 16 * 1024;
/** Largest request body the supervisor accepts: an ensure carries up to 128 hosts of 253 bytes. */
export const SUPERVISOR_BODY_MAX_BYTES = SANDBOX_BODY_MAX_BYTES + 16 * 1024;
export const SUPERVISOR_ENSURE_MAX_BYTES = SUPERVISOR_BODY_MAX_BYTES + BOT_SKILLS_LIMIT * (
  Math.ceil(SKILL_PACKAGE_MAX_BYTES / 3) * 4 + SKILL_MAX_BYTES * 6 + SKILL_PACKAGE_MAX_FILES * 6200
);
/** Longest an authority may stay valid from when it was signed. */
export const SANDBOX_AUTHORITY_MAX_TTL_MS = 10 * 60_000;
/** The computer's home and the only directory the file API and cwd reach. */
export const SANDBOX_WORKSPACE = "/workspace";

const utf8 = new TextEncoder();
const bytes = (text: string): number => utf8.encode(text).length;

/**
 * Rejects absolute paths, NUL, backslashes, Windows drive and UNC paths, `..` and empty segments,
 * and paths that exceed the length limit. Returns null for paths that pass this lexical check.
 * "." names the workspace itself. The path is never URL-decoded again.
 */
export function relativePathProblem(path: string): string | null {
  if (path.length === 0) return "empty";
  if (bytes(path) > SANDBOX_PATH_MAX_BYTES) return "too_long";
  if (path.includes("\u0000")) return "nul";
  if (path.includes("\\")) return "backslash";
  if (path.startsWith("/")) return "absolute";
  if (/^[A-Za-z]:/.test(path)) return "drive";
  if (path === ".") return null;
  const segments = path.split("/");
  if (segments.some((segment) => segment === "..")) return "parent";
  if (segments.some((segment, index) => segment === "" && index !== segments.length - 1)) return "empty_segment";
  return null;
}

export const SandboxPathSchema = z.string().superRefine((path, context) => {
  const problem = relativePathProblem(path);
  if (problem) context.addIssue({ code: z.ZodIssueCode.custom, message: `invalid path: ${problem}` });
});

const attachmentPath = z.string().refine((path) => !/[\p{Cc}]/u.test(path) && !path.endsWith("/"), "Expected a file path")
  .transform((path) => path.startsWith(`${SANDBOX_WORKSPACE}/`)
  ? path.slice(SANDBOX_WORKSPACE.length + 1) : path)
  .pipe(SandboxPathSchema)
  .transform((path) => path.split("/").filter((part) => part && part !== ".").join("/"))
  .pipe(SandboxPathSchema);

export const AttachFilesArgsSchema = z.object({
  paths: z.array(attachmentPath).min(1).max(ATTACHMENTS_MAX_COUNT)
    .refine((paths) => new Set(paths).size === paths.length, "Attachment paths must be distinct")
    .describe("Distinct files to attach to the current reply. Use workspace-relative paths or paths starting with /workspace/."),
}).strict();

const boundedText = (max: number) => z.string().refine((text) => bytes(text) <= max, `larger than ${max} bytes`);

/** The command, working directory, and limits accepted by run_command. */
export const RunCommandArgsSchema = z
  .object({
    command: boundedText(SANDBOX_COMMAND_MAX_BYTES).refine((text) => text.trim() !== "", "empty command").describe("The shell command to run in the bot's sandbox."),
    cwd: SandboxPathSchema.optional().describe("Working directory relative to the workspace. Omit to start at its root."),
    timeoutMs: z.number().int().min(SANDBOX_TIMEOUT_MIN_MS).max(SANDBOX_JOB_TIMEOUT_MAX_MS).optional().describe("Maximum runtime in milliseconds. Up to 120000 in the foreground or 300000 in the background."),
    background: z.boolean().optional().describe("Return a job ID immediately. Use command_job_status to retrieve the result or cancel_command_job to stop it."),
  })
  .strict().refine((args) => args.background || (args.timeoutMs ?? 0) <= SANDBOX_TIMEOUT_MAX_MS, "Foreground command timeout exceeds 120000 ms");
export const CommandJobArgsSchema = z.object({
  jobId: z.string().regex(/^[1-9][0-9]{0,14}\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/).describe("Job ID returned by run_command."),
}).strict();
export const CommandJobStatusSchema = CommandJobArgsSchema.extend({
  status: z.enum(["running", "completed", "failed", "cancelled", "timed_out"]),
  exitCode: z.number().int().nullable(),
  stdout: boundedText(SANDBOX_OUTPUT_MAX_BYTES),
  stderr: boundedText(SANDBOX_OUTPUT_MAX_BYTES),
  truncated: z.boolean(),
}).strict();
export type CommandJobStatus = z.infer<typeof CommandJobStatusSchema>;
export const ListFilesArgsSchema = z.object({ path: SandboxPathSchema.optional().describe("Directory relative to the workspace. Omit to list from the root.") }).strict();
export const ReadFileArgsSchema = z
  .object({
    path: SandboxPathSchema.describe("File path relative to the workspace."),
    maxBytes: z.number().int().min(1).max(SANDBOX_READ_MAX_BYTES).optional().describe("Read at most this many bytes. Omit to use the tool's limit."),
  })
  .strict();
export const WriteFileArgsSchema = z
  .object({
    path: SandboxPathSchema.describe("File path relative to the workspace. The parent directory must exist."),
    content: boundedText(SANDBOX_WRITE_MAX_BYTES).describe("UTF-8 text to write, up to 1 MiB."),
    append: z.boolean().optional().describe("Use true to append. Omit or use false to replace the file."),
  })
  .strict();

/**
 * What one call may do on one computer generation, issued by the worker for a governed operation,
 * signed with the generation's COMPUTER_TOKEN (HMAC-SHA256 over authorityPayload). The computer
 * refuses a bad signature, an expired one or one valid too long, another bot or generation, and a
 * fence lower than the highest it has seen.
 */
export const SandboxAuthoritySchema = z
  .object({
    userId: z.string().uuid(),
    botId: z.string().uuid(),
    runId: z.string().uuid(),
    generation: z.number().int().min(1),
    fence: z.number().int().min(0),
    operationId: z.string().uuid(),
    sessionId: z.string().uuid().optional(),
    /** Epoch milliseconds. */
    issuedAt: z.number().int().min(0),
    expiresAt: z.number().int().min(0),
  })
  .strict();
export type SandboxAuthority = z.infer<typeof SandboxAuthoritySchema>;

/** The exact text the authority signature covers: fixed field order, no whitespace. */
export function authorityPayload(authority: SandboxAuthority): string {
  const { userId, botId, runId, generation, fence, operationId, issuedAt, expiresAt, sessionId } = authority;
  return JSON.stringify(["ownbot.sandbox.v1", userId, botId, runId, generation, fence, operationId, issuedAt, expiresAt,
    ...(sessionId ? [sessionId] : [])]);
}

const Signed = { authority: SandboxAuthoritySchema, signature: z.string().regex(/^[0-9a-f]{64}$/) };

export const SandboxProfileSchema = z.enum(["tool", "agent"]);
export type SandboxProfile = z.infer<typeof SandboxProfileSchema>;

export const AGENT_STDIO_PROTOCOL = "ownbot-stdio-v1";
export const AGENT_STDIO_RENEWAL_HEADER = "ownbot-stdio-renewal";
/** A computer that sends this header accepts the plan usage headers of model replies; older ones accept only the type and retry delay. */
export const AGENT_STDIO_PLAN_USAGE_HEADER = "ownbot-stdio-plan-usage";
export const COMPUTER_SESSIONS_HEADER = "ownbot-computer-sessions";
export const RuntimeActivitySchema = z.object({
  active: z.boolean(),
  retiring: z.boolean().optional(),
  screenControl: z.boolean().optional(),
});
export const AGENT_STDIO_MAX_CHUNK = 64 * 1024;
export const AGENT_STDIO_MAX_LINE = 2 * AGENT_STDIO_MAX_CHUNK;
export const AGENT_STDIO_MAX_BYTES = 32 * 1024 * 1024;
export const AGENT_CLI_ARG_MAX_CHARS = 32 * 1024;
export const AGENT_RELAY_REQUEST_MAX_BYTES = Math.max(SANDBOX_BODY_MAX_BYTES, BOT_MESSAGE_MAX_ARGUMENT_BYTES, SKILL_TOOL_ARGUMENT_MAX_BYTES, HTML_RENDER_ARGUMENT_MAX_BYTES, UI_SHOW_ARGUMENT_MAX_BYTES) + 8 * 1024;
export const AGENT_RELAY_RESPONSE_MAX_BYTES = SKILL_PROVIDER_RESPONSE_MAX_BYTES;
const AGENT_RELAY_RESPONSE_BASE64_LENGTH = Math.ceil(AGENT_RELAY_RESPONSE_MAX_BYTES / 3) * 4;
export const AGENT_STDIO_INPUT_MAX_LINE = AGENT_RELAY_RESPONSE_BASE64_LENGTH + 8 * 1024;
const AGENT_RELAY_BASE64_MAX_LENGTH = Math.ceil(AGENT_RELAY_REQUEST_MAX_BYTES / 3) * 4;
export const AGENT_STDIO_OUTPUT_MAX_LINE = AGENT_RELAY_BASE64_MAX_LENGTH + 8 * 1024;

const AgentStdioData = z.string().min(4).max(Math.ceil(AGENT_STDIO_MAX_CHUNK / 3) * 4)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
const AgentRelayRequestBody = z.string().min(4).max(AGENT_RELAY_BASE64_MAX_LENGTH)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/)
  .refine((value) => value.length % 4 === 0);
/** One relayed MCP HTTP exchange: its id, and only the headers MCP needs (no authorization travels). */
const AgentRelayId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
export const AGENT_RELAY_HEADERS = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"] as const;
const AgentRelayHeaders = z.record(z.enum(AGENT_RELAY_HEADERS), z.string().max(1024));
export const MODEL_REQUEST_MAX_BYTES = AGENT_RELAY_REQUEST_MAX_BYTES;
export const MODEL_REQUEST_HEADERS = [
  "accept", "content-type", "user-agent", "anthropic-version", "anthropic-beta", "x-app", "openai-beta", "originator",
] as const;
/**
 * Plan usage headers a provider CLI reads from its model replies to report its session and weekly limits:
 * Claude's unified rate limits and Codex's primary, secondary and credit windows. Other headers stay on the host.
 */
const MODEL_QUOTA_HEADER = /^(?:anthropic-ratelimit-unified-[a-z0-9-]{1,64}|x-codex-(?:primary|secondary|credits)-[a-z-]{1,32})$/;
const MODEL_QUOTA_VALUE = /^[\x20-\x7e]{0,256}$/;
const MODEL_QUOTA_HEADERS_MAX = 48;
const modelResponseHeader = (name: string, value: string) => (name === "content-type" || name === "retry-after")
  ? value.length <= 1024 : MODEL_QUOTA_HEADER.test(name) && MODEL_QUOTA_VALUE.test(value);

/** The headers of a model reply that may reach the provider CLI, from any header list with lowercase or mixed names. */
export function modelResponseHeaders(headers: Iterable<readonly [string, string]>): Record<string, string> {
  const kept: Record<string, string> = {};
  let quota = 0;
  for (const [raw, value] of headers) {
    const name = raw.toLowerCase();
    if (!modelResponseHeader(name, value) || Object.hasOwn(kept, name)) continue;
    if (name !== "content-type" && name !== "retry-after" && ++quota > MODEL_QUOTA_HEADERS_MAX) continue;
    kept[name] = value;
  }
  return kept;
}
const ModelResponseHeaders = z.record(z.string(), z.string()).refine((headers) => {
  const entries = Object.entries(headers);
  return entries.length <= MODEL_QUOTA_HEADERS_MAX + 2 && entries.every(([name, value]) => modelResponseHeader(name, value));
});
export const AgentModelReplySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("model_head"), id: AgentRelayId, status: z.number().int().min(200).max(599), headers: ModelResponseHeaders }).strict(),
  z.object({ type: z.literal("model_data"), id: AgentRelayId, data: AgentStdioData }).strict(),
  z.object({ type: z.literal("model_end"), id: AgentRelayId, failed: z.boolean() }).strict(),
]);
export type AgentModelReply = z.infer<typeof AgentModelReplySchema>;

export const AgentStdioRequestSchema = z.object({
  ...Signed,
  profile: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
  cwd: SandboxPathSchema.optional(),
  /** Appended to the profile's own arguments; the request line bounds their total size. */
  args: z.array(z.string().max(AGENT_CLI_ARG_MAX_CHARS).refine((arg) => !arg.includes("\0"))).max(64).optional(),
  /** Serve an MCP relay on the computer's loopback for this session; its requests come back as mcp_request frames. */
  relay: z.boolean().optional(),
  modelGateway: ModelGatewayModeSchema.optional(),
  piBackend: PiGatewayBackendSchema.optional(),
  /** The run's catalog model, for a gateway CLI whose config names one model (Kimi, Vibe, Copilot). */
  gatewayModel: GatewayModelIdSchema.optional(),
}).strict();
export const AgentStdioInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("stdin"), data: AgentStdioData }).strict(),
  z.object({ type: z.literal("eof") }).strict(),
  z.object({ type: z.literal("renew_authority"), ...Signed }).strict(),
  ...AgentModelReplySchema.options,
  z.object({
    type: z.literal("mcp_response"), id: AgentRelayId, status: z.number().int().min(100).max(599), headers: AgentRelayHeaders,
    body: z.string().min(4).max(AGENT_RELAY_RESPONSE_BASE64_LENGTH)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/).refine((value) => value.length % 4 === 0).optional(),
  }).strict(),
]);
const AgentStdioFailureSchema = z.enum(["authority_expired", "spawn_failed", "invalid_input", "stdin_failed", "output_limit", "output_failed"]);
export type AgentStdioFailure = z.infer<typeof AgentStdioFailureSchema>;
export const AgentStdioOutputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("authority_renewal"), operationId: SandboxAuthoritySchema.shape.operationId, accepted: z.boolean() }).strict(),
  z.object({ type: z.literal("auth_status"), hasSignInFile: z.boolean() }).strict(),
  z.object({ type: z.literal("stdout"), data: AgentStdioData }).strict(),
  z.object({ type: z.literal("stderr"), data: AgentStdioData }).strict(),
  z.object({
    type: z.literal("exit"), code: z.number().int().nullable(), clean: z.boolean(),
    signal: z.number().int().min(1).max(64).optional(), failure: AgentStdioFailureSchema.optional(),
  }).strict(),
  z.object({ type: z.literal("relay"), port: z.number().int().min(1).max(65_535), token: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  z.object({ type: z.literal("mcp_request"), id: AgentRelayId, method: z.enum(["GET", "POST", "DELETE"]), namespace: z.enum(OWNBOT_TOOL_NAMESPACES).optional(), headers: AgentRelayHeaders, body: AgentRelayRequestBody.optional() }).strict(),
  z.object({
    type: z.literal("model_request"), id: AgentRelayId, method: z.enum(["GET", "POST"]),
    path: z.string().min(1).max(1024).regex(/^\/(?!\/)[!-~]*$/),
    headers: z.record(z.enum(MODEL_REQUEST_HEADERS), z.string().max(2048)), body: AgentRelayRequestBody.optional(),
  }).strict(),
  z.object({ type: z.literal("model_ack"), id: AgentRelayId }).strict(),
  z.object({ type: z.literal("model_cancel"), id: AgentRelayId }).strict(),
  z.object({ type: z.literal("error"), code: z.enum(["invalid_request", "authority_refused", "unknown_profile", "busy", "failed"]) }).strict(),
]);
export type AgentStdioOutput = Exclude<z.infer<typeof AgentStdioOutputSchema>, { type: "error" | "authority_renewal" }>;

/** Parses bounded lines without decoding incomplete UTF-8 or accumulating an unbounded frame. */
export async function* readAgentStdioLines(source: AsyncIterable<Uint8Array>, maxLine = AGENT_STDIO_MAX_LINE, firstLineMax = maxLine): AsyncGenerator<unknown> {
  let limit = firstLineMax;
  let buffer = new Uint8Array(Math.min(limit, AGENT_STDIO_MAX_CHUNK));
  const decode = new TextDecoder("utf-8", { fatal: true });
  let used = 0;
  for await (const chunk of source) {
    for (let from = 0; from < chunk.byteLength;) {
      const end = chunk.indexOf(10, from);
      const part = chunk.subarray(from, end === -1 ? chunk.byteLength : end);
      const needed = used + part.byteLength;
      if (needed > limit) throw new Error("stdio frame too large");
      if (needed > buffer.length) {
        const larger = new Uint8Array(Math.min(limit, Math.max(needed, buffer.length * 2)));
        larger.set(buffer.subarray(0, used));
        buffer = larger;
      }
      buffer.set(part, used);
      used += part.byteLength;
      if (end === -1) break;
      const line = JSON.parse(decode.decode(buffer.subarray(0, used))) as unknown;
      used = 0;
      from = end + 1;
      yield line;
      limit = maxLine;
      if (buffer.length > AGENT_STDIO_MAX_CHUNK || buffer.length > limit) buffer = new Uint8Array(Math.min(limit, AGENT_STDIO_MAX_CHUNK));
    }
  }
  if (used !== 0) throw new Error("incomplete stdio frame");
}

export const ExecRequestSchema = z
  .object({
    ...Signed,
    command: boundedText(SANDBOX_COMMAND_MAX_BYTES),
    cwd: SandboxPathSchema.optional(),
    timeoutMs: z.number().int().min(SANDBOX_TIMEOUT_MIN_MS).max(SANDBOX_TIMEOUT_MAX_MS),
  })
  .strict();
export const CommandJobStartSchema = ExecRequestSchema.extend({ timeoutMs: z.number().int().min(SANDBOX_TIMEOUT_MIN_MS).max(SANDBOX_JOB_TIMEOUT_MAX_MS) });
export const CommandJobControlSchema = CommandJobArgsSchema.extend(Signed).strict();
export const ListRequestSchema = z.object({ ...Signed, path: SandboxPathSchema }).strict();
export const VerifyNativePathRequestSchema = ListRequestSchema.extend({ allowMissing: z.boolean() });
export const VerifyNativePathResponseSchema = z.object({ ok: z.literal(true) }).strict();
export const ReadRequestSchema = z.object({ ...Signed, path: SandboxPathSchema, maxBytes: z.number().int().min(1).max(SANDBOX_READ_MAX_BYTES) }).strict();
export const VisualMediaRequestSchema = z.object({
  ...Signed, url: z.string().refine((url) => !!visualMediaUrl(url)),
  kind: VisualMediaKindSchema, maxBytes: z.number().int().min(1).max(VISUAL_MEDIA_LIMITS.video),
}).strict().refine(({ kind, maxBytes }) => maxBytes <= VISUAL_MEDIA_LIMITS[kind]);
export const ReadRawRequestSchema = z.object({ ...Signed, path: z.string(), maxBytes: z.number().int().min(1).max(ARTIFACT_MAX_BYTES) }).strict();
export const FileTransferRenewalSchema = z.object({ ...Signed, transferId: SandboxAuthoritySchema.shape.operationId }).strict();
export const WriteRawRequestSchema = z.object({ ...Signed, path: z.string() }).strict();
export const WriteRequestSchema = z
  .object({ ...Signed, path: SandboxPathSchema, content: boundedText(SANDBOX_WRITE_MAX_BYTES), append: z.boolean() })
  .strict();
export type ExecRequest = z.infer<typeof ExecRequestSchema>;
export type ListRequest = z.infer<typeof ListRequestSchema>;
export type ReadRequest = z.infer<typeof ReadRequestSchema>;
export type WriteRequest = z.infer<typeof WriteRequestSchema>;

/** One NDJSON line of /exec: output, then exactly one exit (or one fixed error). */
export const ProcessFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("stdout"), data: boundedText(SANDBOX_FRAME_MAX_BYTES) }).strict(),
  z.object({ type: z.literal("stderr"), data: boundedText(SANDBOX_FRAME_MAX_BYTES) }).strict(),
  // clean: nothing the command started is left running in the computer (else the lifecycle removes it).
  z.object({ type: z.literal("exit"), code: z.number().int().nullable(), timedOut: z.boolean(), truncated: z.boolean(), clean: z.boolean() }).strict(),
]);
export type ProcessFrame = z.infer<typeof ProcessFrameSchema>;

export const FileEntrySchema = z.object({ path: z.string(), type: z.enum(["file", "directory", "other"]), size: z.number().int().min(0).optional() }).strict();
export const ListResponseSchema = z.object({ entries: z.array(FileEntrySchema).max(SANDBOX_LIST_MAX_ENTRIES), truncated: z.boolean() }).strict();
export const ReadResponseSchema = z.object({ content: z.string(), truncated: z.boolean() }).strict();
export const WriteResponseSchema = z.object({ bytes: z.number().int().min(0) }).strict();
export type FileEntry = z.infer<typeof FileEntrySchema>;

/** Fixed errors of the computer API: never a message from the system or the command. */
export const COMPUTER_ERRORS = [
  "unauthorized",
  "authority_refused",
  "invalid_request",
  "busy",
  "already_exists",
  "path_refused",
  "not_found",
  "not_a_file",
  "not_a_directory",
  "binary_unsupported",
  "too_large",
  "insufficient_space",
  "unavailable",
  "failed",
  "unknown_profile",
] as const;
export type ComputerError = (typeof COMPUTER_ERRORS)[number];
export const ComputerErrorSchema = z.object({ error: z.enum(COMPUTER_ERRORS) }).strict();

export const ShellIsolationModeSchema = z.enum(["landlock", "namespace", "none"]);
export type ShellIsolationMode = z.infer<typeof ShellIsolationModeSchema>;

/**
 * The computer's health check reports readiness and probe results. `offline` means there is no
 * direct route out. The worker requires `proxy` to confirm that the egress proxy responds.
 * `desktop` means the managed desktop and browser passed startup checks. Older images omit
 * `shellIsolation`, which is the shell jail's startup probe result.
 */
export const ComputerHealthSchema = z
  .object({ ready: z.boolean(), guard: z.boolean(), offline: z.boolean(), proxy: z.boolean(), workspace: z.boolean(), desktop: z.boolean().optional(), teamWorkspace: z.literal(true).optional(), teamIsolation: z.literal(true).optional(), shellIsolation: ShellIsolationModeSchema.optional() })
  .strict();
export type ComputerHealth = z.infer<typeof ComputerHealthSchema>;

export const TEAM_COMPUTER_BOTS = "/team/bots";
export const TEAM_COMPUTER_SHARED = "/team/shared";
export const TEAM_CLI_LOGIN = "/opt/ownbot/team-login";

/**
 * The sandbox network: every bot has its own egress proxy, reachable from
 * its computer only, as this alias on the bot's network. Commands get it as HTTP(S)_PROXY,
 * without credentials; NO_PROXY is empty.
 */
export const SANDBOX_EGRESS_PROXY_HOST = "egress-proxy";
export const SANDBOX_EGRESS_PROXY_PORT = 4750;
export const SANDBOX_EGRESS_PROXY_URL = `http://${SANDBOX_EGRESS_PROXY_HOST}:${SANDBOX_EGRESS_PROXY_PORT}`;
export const SANDBOX_EGRESS_MAX_HOSTS = 128;
export const SANDBOX_EGRESS_HOST_MAX_LENGTH = 253;

/**
 * Why `host` is not an exact canonical host name, or null when it is one: lower-case ASCII already
 * in IDNA canonical form (an A-label for an international name), at least two labels of 1–63
 * [a-z0-9-] not starting or ending with "-", at most 253 bytes, the last label not all digits (no
 * IPv4 in any notation), and no IP literal, wildcard, port, path, user info or trailing dot. Same
 * rules as the proxy (apps/egress-proxy/wrapper/policy.go HostProblem).
 */
export function egressHostProblem(host: string): string | null {
  if (host.length === 0) return "empty";
  if (host.length > SANDBOX_EGRESS_HOST_MAX_LENGTH) return "too_long";
  if (!/^[\x21-\x7e]+$/.test(host)) return "not_ascii";
  if (host.includes("*")) return "wildcard";
  if (host.includes(":") || host.includes("[")) return "ip_literal";
  const labels = host.split(".");
  if (labels.length < 2) return "single_label";
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return "bad_label";
    if (!/^[a-z0-9-]+$/.test(label)) return "bad_character";
    if (label.startsWith("-") || label.endsWith("-")) return "bad_label";
  }
  if (/^[0-9]+$/.test(labels.at(-1)!)) return "numeric_tld";
  // The WHATWG URL parser applies IDNA (UTS #46): a host already canonical comes back unchanged.
  let canonical: string;
  try {
    canonical = new URL(`http://${host}/`).hostname;
  } catch {
    return "not_canonical";
  }
  return canonical === host ? null : "not_canonical";
}

export const EgressHostSchema = z.string().superRefine((host, context) => {
  const problem = egressHostProblem(host);
  if (problem) context.addIssue({ code: z.ZodIssueCode.custom, message: `invalid host: ${problem}` });
});

/** At most SANDBOX_EGRESS_MAX_HOSTS exact hosts, no duplicate. */
export const EgressHostListSchema = z
  .array(EgressHostSchema)
  .max(SANDBOX_EGRESS_MAX_HOSTS)
  .superRefine((hosts, context) => {
    if (new Set(hosts).size !== hosts.length) context.addIssue({ code: z.ZodIssueCode.custom, message: "duplicate host" });
  });

/** The policy a bot's proxy enforces, rendered by the supervisor from this validated data only. */
export const EgressPolicySchema = z.object({ revision: z.number().int().min(1).max(2_147_483_647), hosts: EgressHostListSchema, mode: z.enum(["allowlist", "open"]).optional(), memberUserId: z.string().uuid().optional() }).strict();
export type EgressPolicy = z.infer<typeof EgressPolicySchema>;

const OwnerScope = {
  ownerKey: z.string().regex(/^[0-9a-f]{64}$/),
  generation: z.number().int().min(1),
  fence: z.number().int().min(0),
};
const TeamComputerKeySchema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * The supervisor's trusted envelope for ensure; no Docker option, image, mount or
 * env. egress: the bot's effective policy (owner ∩ operator), from which the supervisor alone renders
 * its proxy's configuration.
 */
export const EnsureRequestSchema = z.object({
  ...OwnerScope, egress: EgressPolicySchema, profile: SandboxProfileSchema.optional(),
  agentProvider: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional(),
  agentVersion: z.string().min(1).max(80).optional(),
  personalProviderHome: PersonalProviderHomeSchema.optional(),
  modelGateway: z.literal(true).optional(),
  memberComputer: z.literal(true).optional(),
  skills: NativeSkillSnapshotSchema.optional(),
  sharedWorkspace: z.literal(true).optional(),
  teamKey: TeamComputerKeySchema.optional(),
  teamShared: z.literal(true).optional(),
  join: z.literal(true).optional(),
}).strict().refine((request) => (!request.agentProvider || request.profile === "agent") &&
  (!request.agentVersion || request.agentProvider) &&
  (!request.teamShared || request.teamKey) &&
  (!request.memberComputer || (!request.teamKey && !request.sharedWorkspace && (!request.agentProvider || request.personalProviderHome || request.modelGateway))) &&
  (!request.personalProviderHome || (request.agentProvider && !request.teamKey && !request.sharedWorkspace)) &&
  (!request.modelGateway || ModelGatewayProviderSchema.safeParse(request.agentProvider).success) &&
  // A computer uses either the member's own home or the owner's account through the gateway, never both.
  !(request.personalProviderHome && request.modelGateway));
export const StopRequestSchema = z.object({
  ...OwnerScope,
  revoke: z.literal(true).optional(),
  graceful: z.literal(true).optional(),
  ifExited: z.literal(true).optional(),
  activity: z.enum(["idle", "owner"]).optional(),
}).strict();
export type EnsureRequest = z.infer<typeof EnsureRequestSchema>;
export type StopRequest = z.infer<typeof StopRequestSchema>;

export const WorkspaceRevisionSchema = z.object({ id: z.string().uuid(), savedAt: z.string().datetime() }).strict();
export const WorkspaceRevisionsSchema = z.array(WorkspaceRevisionSchema).max(5);
export const ComputerMaintenanceSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("recover"), revision: z.string().uuid().optional() }).strict(),
  z.object({ action: z.literal("reset") }).strict(),
  z.object({ action: z.literal("update") }).strict(),
]);
export type ComputerMaintenance = z.infer<typeof ComputerMaintenanceSchema>;
export const WorkspaceMaintenanceResultSchema = z.object({ ok: z.literal(true) }).strict();
export const WorkspaceOperationSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("revisions") }).strict(),
  z.object({ action: z.literal("list"), path: SandboxPathSchema }).strict(),
  z.object({ action: z.literal("preview"), path: SandboxPathSchema }).strict(),
  ...ComputerMaintenanceSchema.options,
]);
export type WorkspaceOperation = z.infer<typeof WorkspaceOperationSchema>;
export const WorkspaceRequestSchema = z.object({ ...OwnerScope, sharedWorkspace: z.literal(true).optional(), operation: WorkspaceOperationSchema }).strict();
export type WorkspaceRequest = z.infer<typeof WorkspaceRequestSchema>;
export const SupervisorJobRequestSchema = CommandJobArgsSchema.extend({
  ...OwnerScope, action: z.enum(["status", "cancel"]), authority: SandboxAuthoritySchema,
}).strict();
export type SupervisorJobRequest = z.infer<typeof SupervisorJobRequestSchema>;
export const WORKSPACE_OPERATION_TIMEOUT_MS = 180_000;

export const EnsureResponseSchema = z
  .object({
    providerRef: z.string().min(1).max(128),
    generation: z.number().int().min(1),
    endpoint: z.object({ host: z.string().ip({ version: "v4" }), port: z.number().int().min(1).max(65_535) }).strict(),
    token: z.string().regex(/^[0-9a-f]{64}$/),
    specHash: z.string().regex(/^[0-9a-f]{64}$/),
    fresh: z.boolean(),
    sessionCapacity: z.number().int().min(1).max(8).optional(),
    agentVersion: z.string().min(1).max(80).optional(),
  personalProviderHome: PersonalProviderHomeSchema.optional(),
  })
  .strict();
export type EnsureResponse = z.infer<typeof EnsureResponseSchema>;

export const InventoryEntrySchema = z
  .object({
    providerRef: z.string(),
    botId: z.string().uuid(),
    ownerHash: z.string(),
    generation: z.number().int().min(1),
    state: z.string(),
    specHash: z.string(),
    teamKey: TeamComputerKeySchema.optional(),
  })
  .strict();
export type InventoryEntry = z.infer<typeof InventoryEntrySchema>;

export const SUPERVISOR_ERRORS = ["unauthorized", "invalid_request", "conflict", "busy", "not_found", "too_large", "insufficient_space", "backup_failed", "unavailable", "egress_firewall_required", "skills_snapshot_invalid", "provider_config_invalid", "provider_not_installed", "provider_pin_not_installed", "provider_private_only", "failed"] as const;
export const SANDBOX_EGRESS_FIREWALL_MESSAGE = "Web access requires host firewall rules. On the Docker host, run: sudo bash apps/supervisor/scripts/restrict-computer-egress.sh";
export const SupervisorErrorSchema = z.object({ error: z.enum(SUPERVISOR_ERRORS) }).strict();

/** The states of a bot's computer row (bot_computers). */
export const COMPUTER_STATES = ["stopped", "booting", "running", "suspending", "suspended", "error"] as const;
export type ComputerState = (typeof COMPUTER_STATES)[number];
/** The providers a computer row may name ("none" never makes one). */
export const COMPUTER_PROVIDER_KINDS = ["docker", "kubernetes", "fake"] as const;
export type ComputerProviderKind = (typeof COMPUTER_PROVIDER_KINDS)[number];
export type AgentRelayResponse = Extract<z.infer<typeof AgentStdioInputSchema>, { type: "mcp_response" }>;

/**
 * The key of a provider whose CLI reads one of many key variables (Pi): the owner
 * stores `NAME=value`, and the agent computer sets that variable. Only the single-key variables Pi
 * documents (Pi v1.1.0, docs/providers.md) are accepted, so a stored key never sets PATH, HOME,
 * proxy or OwnBot variables.
 */
export const AGENT_NAMED_KEY = "*";
export const PI_KEY_VARIABLES: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "GEMINI_API_KEY", "MISTRAL_API_KEY", "GROQ_API_KEY",
  "CEREBRAS_API_KEY", "XAI_API_KEY", "OPENROUTER_API_KEY", "AI_GATEWAY_API_KEY", "ZAI_API_KEY", "OPENCODE_API_KEY",
  "HF_TOKEN", "FIREWORKS_API_KEY", "TOGETHER_API_KEY", "KIMI_API_KEY", "MINIMAX_API_KEY", "MOONSHOT_API_KEY",
  "NVIDIA_API_KEY", "COPILOT_GITHUB_TOKEN",
]);

/**
 * OpenCode's key setting: an OpenCode Go key, which goes in OpenCode's config for the `opencode-go`
 * provider (not OPENCODE_API_KEY, which would replace its free models) and only when one is stored.
 */
export const OPENCODE_GO_KEY = "OPENCODE_CONFIG_CONTENT";

/**
 * Codex's built-in OpenAI provider reads only its sign-in, never OPENAI_API_KEY. With a saved key,
 * Codex uses this provider instead: the same API, authenticated by the key in the environment.
 */
export const CODEX_KEY_FLAGS: readonly string[] = [
  "-c", 'model_provider="ownbot_openai_key"',
  "-c", 'model_providers.ownbot_openai_key.name="OpenAI"',
  "-c", 'model_providers.ownbot_openai_key.base_url="https://api.openai.com/v1"',
  "-c", 'model_providers.ownbot_openai_key.env_key="OPENAI_API_KEY"',
  "-c", 'model_providers.ownbot_openai_key.wire_api="responses"',
];

/** The environment a provider CLI gets from its stored key: none for a malformed or unknown key. */
export function agentKeyEnvironment(keyEnv: string, stored: string): Record<string, string> {
  const key = stored.trim();
  if (!key || key.length > 4096 || /[\0\n\r]/.test(key)) return {};
  if (keyEnv === AGENT_NAMED_KEY) {
    const named = parseNamedAgentKey(key);
    return named ? { [named.name]: named.value } : {};
  }
  // Copilot's named OpenAI key is used by the host model gateway only.
  if (keyEnv === "COPILOT_GITHUB_TOKEN" && key.startsWith("OPENAI_API_KEY=")) return {};
  if (keyEnv === OPENCODE_GO_KEY) return { [OPENCODE_GO_KEY]: JSON.stringify({ provider: { "opencode-go": { options: { apiKey: key } } } }) };
  return { [keyEnv]: key };
}

/** A stored `NAME=value` key whose NAME is one of PI_KEY_VARIABLES, else undefined. */
export function parseNamedAgentKey(stored: string): { name: string; value: string } | undefined {
  const match = /^([A-Z][A-Z0-9_]*)=([!-~]+)$/.exec(stored.trim());
  return match && PI_KEY_VARIABLES.has(match[1]!) ? { name: match[1]!, value: match[2]! } : undefined;
}
