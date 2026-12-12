import { createGuardedFetch, type GuardedFetch } from "@ownbot/adapters";
import { API_KEY_METHODS, apiKeyUrl, type ApiKeyAuth, type SecretRequestArgs } from "@ownbot/contracts";

const DEADLINE_MS = 30_000;
const MAX_RESPONSE_BYTES = 1_048_576;
const RESPONSE_HEADERS = ["content-type", "etag", "last-modified", "retry-after"] as const;
const REDACTED = "\uFFFD";

function encodedForms(value: string) {
  const bytes = Buffer.from(value);
  const percent = encodeURIComponent(value);
  const allPercent = [...bytes].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
  const lowerHex = (text: string) => text.replace(/%[\dA-F]{2}/g, (part) => part.toLowerCase());
  const upperHex = (text: string) => text.replace(/%[\da-f]{2}/g, (part) => part.toUpperCase());
  const unicode = [...value].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
  const base64 = bytes.toString("base64");
  return [value, base64, base64.replace(/=+$/, ""), base64.replaceAll("+", "-").replaceAll("/", "_"), bytes.toString("base64url"), percent, lowerHex(percent), allPercent, upperHex(allPercent),
    new URLSearchParams([["", value]]).toString().slice(1), JSON.stringify(value).slice(1, -1), unicode,
    unicode.replace(/[a-f]/g, (part) => part.toUpperCase()), value.replaceAll("/", "\\/")];
}

function keyEchoes(value: string, auth: ApiKeyAuth) {
  return [...new Set(auth.type === "basic" ? [...encodedForms(value), ...encodedForms(`${auth.username}:${value}`)] : encodedForms(value))]
    .sort((left, right) => right.length - left.length);
}

function redactEscaped(text: string, value: string, tokens: RegExp, decode: (token: string) => string) {
  let shift = 0;
  const offsets: { at: number; shift: number }[] = [];
  const decoded = text.replace(tokens, (token: string, offset: number) => {
    const at = offset - shift;
    shift += token.length - 1;
    offsets.push({ at, shift });
    return decode(token);
  });
  if (!offsets.length) return text;
  let nextOffset = 0;
  const toOriginal = (index: number) => {
    while (offsets[nextOffset] && offsets[nextOffset]!.at < index) nextOffset++;
    return index + (offsets[nextOffset - 1]?.shift ?? 0);
  };
  const result: string[] = [];
  let from = 0;
  let rawFrom = 0;
  for (let at = decoded.indexOf(value); at >= 0; at = decoded.indexOf(value, from)) {
    result.push(text.slice(rawFrom, toOriginal(at)), REDACTED);
    from = at + value.length;
    rawFrom = toOriginal(from);
  }
  return result.length ? result.join("") + text.slice(rawFrom) : text;
}

function redactApiKey(text: string, value: string, echoes: readonly string[]) {
  const percentDecoded = redactEscaped(text, value, /%[0-9a-f]{2}/gi, (token) => String.fromCharCode(parseInt(token.slice(1), 16)));
  const jsonDecoded = redactEscaped(percentDecoded, value, /\\(?:u00[0-9a-fA-F]{2}|["\\/bfnrt])/g,
    (token) => JSON.parse(`"${token}"`) as string);
  return echoes.reduce((result, echo) => result.replaceAll(echo, REDACTED), jsonDecoded);
}

function requestBody(body: NonNullable<SecretRequestArgs["body"]>): [string, string] {
  switch (body.type) {
    case "json": return [JSON.stringify(body.value), "application/json"];
    case "form": return [new URLSearchParams(body.value).toString(), "application/x-www-form-urlencoded"];
    case "text": return [body.value, "text/plain; charset=utf-8"];
  }
}

export async function requestWithApiKey(input: SecretRequestArgs, key: { origin: string; auth: ApiKeyAuth; value: string },
  signal: AbortSignal, fetch?: GuardedFetch, onSent?: () => void) {
  const url = apiKeyUrl(input.url);
  const credentialHeader = key.auth.type === "header" ? key.auth.name : "authorization";
  const headers = new Headers(input.headers);
  if (!url || url.origin !== key.origin || headers.has(credentialHeader)) return { error: "Authenticated request refused." };
  const echoes = keyEchoes(key.value, key.auth);
  const hasEcho = (text: string) => echoes.some((echo) => text.includes(echo));
  if (hasEcho(url.search.slice(1)) || [...url.searchParams].some(([name, value]) => hasEcho(name) || hasEcho(value))) {
    return { error: "Authenticated request refused." };
  }
  const redact = (text: string) => redactApiKey(text, key.value, echoes);
  try {
    const value = key.auth.type === "header" ? key.value : key.auth.type === "bearer" ? `Bearer ${key.value}`
      : `Basic ${Buffer.from(`${key.auth.username}:${key.value}`).toString("base64")}`;
    headers.set(credentialHeader, value);
    headers.set("accept-encoding", "identity");
    const [body, contentType] = input.body ? requestBody(input.body) : [];
    if (contentType && !headers.has("content-type")) headers.set("content-type", contentType);
    if (body !== undefined) headers.set("content-length", String(Buffer.byteLength(body)));
    const dial = fetch ?? createGuardedFetch({ methods: API_KEY_METHODS,
      allowPrivate: false, connectTimeoutMs: 10_000, idleTimeoutMs: 10_000, maxBodyBytes: MAX_RESPONSE_BYTES, onRequestSent: onSent });
    const response = await dial(url, { headers, body, method: input.method, redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(DEADLINE_MS)]) });
    if (fetch) onSent?.();
    const encoding = response.headers.get("content-encoding");
    if ((response.status >= 300 && response.status < 400) || (encoding !== null && encoding !== "identity")) {
      await response.body?.cancel();
      return { error: "Authenticated response refused." };
    }
    const responseHeaders = Object.fromEntries(RESPONSE_HEADERS.flatMap((name) => {
      const value = response.headers.get(name);
      return value === null ? [] : [[name, redact(value).slice(0, 512)]];
    }));
    const text = redact(await response.text());
    return { status: response.status, headers: responseHeaders, body: text.slice(0, 10_000), truncated: text.length > 10_000 };
  } catch {
    return { error: "Authenticated request failed." };
  }
}
