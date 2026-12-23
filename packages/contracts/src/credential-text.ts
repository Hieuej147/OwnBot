/**
 * Whether supplied text contains something that reads as a real credential: a known token
 * shape, URL credentials, or a secret-named key set to a literal of 8+ characters with no spaces.
 * Code such as `password = input.value` and prose such as `error = 'Password too short'` pass.
 */
export function holdsCredential(value: string): boolean {
  return redactKnownShapes(value) !== value
    || /[\w-]*(?:token|password|secret|api[_-]?key|authorization)["']?\s*[:=]\s*(?:"[^"\s]{8,}"|'[^'\s]{8,}')/i.test(value);
}

function redactKnownShapes(value: string): string {
  return value.replace(/\b(?:sk-(?:ant-|proj-)?|gh[opurs]_|github_pat_|xox[baprs]-|ya29\.|AIza)[A-Za-z0-9_-]{16,}\b/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g, "Bearer [redacted]")
    .replace(/(https?:\/\/)[^\s/"'@:]+:[^\s/"'@]+@/gi, "$1[redacted]@");
}
