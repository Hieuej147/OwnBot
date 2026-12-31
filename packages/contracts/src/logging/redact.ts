/**
 * The one redaction rule every log record passes before any sink: a field
 * whose key names content or a secret is replaced by REDACTED, at any depth; every string is
 * scrubbed of secrets and URLs; an Error keeps only its name, filtered message, call frames and
 * cause. Depth and causes are bounded. Modeled on rakazo packages/logging (redaction.ts,
 * serialize-error.ts), without its free-form message.
 */

export const REDACTED = "[Redacted]";

/** Longest error message (in code points) a log line carries. */
export const INTERNAL_ERROR_MESSAGE_LIMIT = 500;

const MAX_DEPTH = 6;
const MAX_CAUSE_DEPTH = 3;

/** Keys that hold content, whole (normalized: lower case, letters and digits only). */
const CONTENT_KEYS = new Set(["reasoning", "reasoningtext", "reasoningcontent", "reasoningdetails", "content", "message", "messages", "prompt", "body", "header", "headers", "url", "email"]);
/** Parts of a key that name a secret. */
const SECRET_KEY = /authorization|cookie|token|secret|password|passwd|credential|apikey/;

const URL_TEXT = /\b(?:https?|wss?|postgres(?:ql)?|mysql|redis|rediss|mongodb(?:\+srv)?|amqps?):\/\/[^\s"'<>]+/gi;
/** user:pass@ in a URL whose scheme URL_TEXT does not drop whole. */
const URL_USERINFO_TEXT = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi;
const URL_QUERY_SECRET_TEXT = /([?&](?:token|access_token|key|api_key|apikey)=)[^\s&#"'<>]+/gi;
const EMAIL_TEXT = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const AUTH_SCHEME_TEXT = /\b(Bearer|Basic)\s+[^\s"',;&)]+/gi;
/** Another authorization scheme (Token, Bot, Digest...): the scheme and its credential, as one value. */
const AUTHORIZATION_TEXT = new RegExp(
  `(\\b(?:proxy${"[\\s_-]?"})?authorization["']?\\s*[:=]\\s*["']?)(?!\\[Redacted\\]|(?:Bearer|Basic)\\s)` +
    `[A-Za-z][\\w.~+/-]*\\s+[^\\s"',;&)}]+`,
  "gi",
);
/** A PEM private key block, or its start when the text was cut before the END line. */
const PRIVATE_KEY_BLOCK_TEXT = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
/** A cookie header carries several values: everything after its label, to the end of the line. */
const COOKIE_TEXT = /\b((?:set[\s_-]?)?cookie["']?\s*[:=]\s*)[^\r\n]+/gi;
const SEP = "[\\s_-]?";
const CREDENTIAL_LABEL = [
  `(?:x${SEP})?api${SEP}key`,
  `(?:proxy${SEP})?authorization`,
  `(?:client${SEP})?secret`,
  "passw(?:or)?d",
  // Not "tokens" or "tokenizer": provider errors report token counts (max_tokens, input_tokens) and tokenizers.
  `(?:(?:access|refresh)${SEP})?token(?!s|izer)`,
  `private${SEP}key`,
  "session",
].join("|");
/** A label (maybe quoted, maybe inside a longer identifier), ":" or "=", then the value, maybe quoted. */
const LABELED_CREDENTIAL_TEXT = new RegExp(
  `(\\b[A-Za-z0-9_-]*(?:${CREDENTIAL_LABEL})[A-Za-z0-9_-]*["']?\\s*[:=]\\s*)` +
    `(?!\\[Redacted\\]|(?:Bearer|Basic)\\s)(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s"',;&)}]+)`,
  "gi",
);
const BARE_SECRET_TEXT = new RegExp(
  [
    "sk-(?:or-v1-|ant-|proj-)?[A-Za-z0-9_-]{8,}",
    "eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+",
    "AIza[0-9A-Za-z_-]{30,}",
    "gh[ops]_[A-Za-z0-9]{20,}",
    "github_pat_[A-Za-z0-9_]{20,}",
    "glpat-[A-Za-z0-9_-]{20,}",
    "ya29\\.[A-Za-z0-9_-]{20,}",
    "xox[abeoprs]-[A-Za-z0-9-]{10,}",
    "xapp-[A-Za-z0-9-]{10,}",
    "hf_[A-Za-z0-9]{30,}",
    "AKIA[0-9A-Z]{16}",
  ]
    .map((format) => `\\b${format}\\b`)
    .join("|"),
  "g",
);
/** A long hex or base64 run (with a digit) right after "key" or "token". */
const KEYED_BLOB_TEXT = /\b(key|token)(\s*[:=]?\s*["']?)(?=[A-Za-z+/_-]*[0-9])[A-Za-z0-9+/_-]{20,}={0,2}/gi;

/**
 * `text` without URLs, e-mail addresses, credentials and API keys. Best effort: no pattern list
 * catches every secret format. The primary rule is that free text reaches the log only through
 * an unexpected error (http.internal_error, health.db_unavailable) and run.internal_error's
 * message/stack; every other event carries metadata only (types.ts).
 */
export function redactText(text: string): string {
  return text
    .replace(PRIVATE_KEY_BLOCK_TEXT, REDACTED)
    .replace(URL_TEXT, REDACTED)
    .replace(URL_USERINFO_TEXT, `$1${REDACTED}@`)
    .replace(URL_QUERY_SECRET_TEXT, `$1${REDACTED}`)
    .replace(EMAIL_TEXT, REDACTED)
    .replace(AUTH_SCHEME_TEXT, `$1 ${REDACTED}`)
    .replace(AUTHORIZATION_TEXT, `$1${REDACTED}`)
    .replace(COOKIE_TEXT, `$1${REDACTED}`)
    .replace(LABELED_CREDENTIAL_TEXT, `$1${REDACTED}`)
    .replace(BARE_SECRET_TEXT, REDACTED)
    .replace(KEYED_BLOB_TEXT, `$1$2${REDACTED}`);
}

/**
 * An error message as the server log may hold it. drizzle's DrizzleQueryError appends
 * "params: <bound values>" to the SQL, and those values can be user content, so the first
 * "params:" and everything after it are dropped before truncating.
 */
export function loggableErrorMessage(message: string): string {
  const params = message.indexOf("params:");
  const kept = (params === -1 ? message : message.slice(0, params)).trimEnd();
  return Array.from(kept).slice(0, INTERNAL_ERROR_MESSAGE_LIMIT).join("");
}

/**
 * The call frames of a stack, without its header: V8 starts a stack with "<name>: <message>",
 * which would put the unfiltered message back into the log.
 */
export function stackFrames(stack: string | undefined): string | undefined {
  if (!stack) return undefined;
  const frames = stack.split("\n").filter((line) => /^\s+at /.test(line));
  return frames.length > 0 ? frames.join("\n") : undefined;
}

/** An error's message as a CLI script prints it: filtered and scrubbed like a logged one. */
export function redactedErrorMessage(error: unknown): string {
  return redactText(loggableErrorMessage(error instanceof Error ? error.message : String(error)));
}

function sensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return CONTENT_KEYS.has(normalized) || SECRET_KEY.test(normalized);
}

function serializeError(error: Error, causes: number): Record<string, unknown> {
  const serialized: Record<string, unknown> = {
    name: redactText(error.name || "Error"),
    message: redactText(loggableErrorMessage(error.message)),
  };
  const frames = stackFrames(error.stack);
  if (frames !== undefined) serialized.stack = redactText(frames);
  if (error.cause !== undefined) {
    serialized.cause = causes < MAX_CAUSE_DEPTH ? redactValue(error.cause, 0, causes + 1) : "[Truncated]";
  }
  return serialized;
}

/**
 * A field of a reasoning frame that holds its text: delta/text of an AG-UI REASONING_* frame, and the
 * whole payload of the runtime's internal `{type: "reasoning"}` event (its delta rides there).
 */
function reasoningText(record: object, key: string): boolean {
  const type = (record as { type?: unknown }).type;
  if (typeof type !== "string") return false;
  if (type === "reasoning") return key === "payload" || key === "delta" || key === "text";
  return type.startsWith("REASONING_") && (key === "delta" || key === "text");
}

function redactValue(value: unknown, depth: number, causes: number): unknown {
  if (typeof value === "string") return redactText(value);
  if (typeof value === "bigint") return String(value);
  if (value === null || typeof value !== "object") return typeof value === "function" || typeof value === "symbol" ? undefined : value;
  if (value instanceof Error) return serializeError(value, causes);
  if (depth >= MAX_DEPTH) return "[Truncated]";
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1, causes) ?? null);
  if (value instanceof Date) return value.toISOString();
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return `[${value.constructor?.name ?? "Object"}]`;
  const out: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (nested === undefined) continue;
    const redacted = sensitiveKey(key) || reasoningText(value, key) ? REDACTED : redactValue(nested, depth + 1, causes);
    if (redacted !== undefined) out[key] = redacted;
  }
  return out;
}

/**
 * An event's fields as a log record holds them. A top-level `message` is the one exception to the
 * key rule (run.internal_error's, filtered at the callsite): it is filtered and scrubbed as text,
 * like an error message, not dropped.
 */
export function redactEntry(entry: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    const redacted =
      key === "message" && typeof value === "string"
        ? redactText(loggableErrorMessage(value))
        : sensitiveKey(key) || reasoningText(entry, key)
          ? REDACTED
          : redactValue(value, 1, 0);
    if (value !== undefined && redacted !== undefined) out[key] = redacted;
  }
  return out;
}
