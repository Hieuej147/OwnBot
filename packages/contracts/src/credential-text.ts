/**
 * Key-name endings that name a secret: passwords, client secrets, API and private keys,
 * authorization values, and access-style tokens. A bare "token" counts only as the whole key, so
 * data handed to an agent stays readable: page cursors (nextPageToken, page_token), sync tokens,
 * and token counts are not secrets.
 */
export const SECRET_KEY_END = String.raw`(?:(?<![\w-])token|(?:access|refresh|id|auth|session|bearer|oauth|api|csrf|xsrf)[_-]?token|passw(?:or)?d|secret|api[_-]?key|authorization|private[_-]?key)`;

const SECRET_KEY_NAME = new RegExp(`${SECRET_KEY_END}$`, "i");

/** Whether a field name holds a secret value; see SECRET_KEY_END. */
export function isSecretKeyName(name: string): boolean {
  return SECRET_KEY_NAME.test(name);
}

/**
 * A secret-named key, read once from its first character (lookahead plus backreference is atomic),
 * so long base64 or identifier runs stay linear. A backtracking key prefix took tens of seconds
 * on Gmail message bodies and stopped the worker's lease heartbeat.
 */
export const SECRET_KEY_TEXT = String.raw`(?<![\w-])(?=(?<secretKey>[\w-]+))\k<secretKey>(?<=${SECRET_KEY_END})`;

const SECRET_LITERAL = new RegExp(`${SECRET_KEY_TEXT}["']?\\s*[:=]\\s*(?:"[^"\\s]{8,}"|'[^'\\s]{8,}')`, "i");

/**
 * Whether supplied text contains something that reads as a real credential: a known token
 * shape, URL credentials, or a secret-named key set to a literal of 8+ characters with no spaces.
 * Code such as `password = input.value` and prose such as `error = 'Password too short'` pass.
 */
export function holdsCredential(value: string): boolean {
  return redactKnownShapes(value) !== value || SECRET_LITERAL.test(value);
}

function redactKnownShapes(value: string): string {
  return value.replace(/\b(?:sk-(?:ant-|proj-)?|gh[opurs]_|github_pat_|xox[baprs]-|ya29\.|AIza)[A-Za-z0-9_-]{16,}\b/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g, "Bearer [redacted]")
    .replace(/(https?:\/\/)[^\s/"'@:]+:[^\s/"'@]+@/gi, "$1[redacted]@");
}
