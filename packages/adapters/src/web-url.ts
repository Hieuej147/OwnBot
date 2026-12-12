import { classifyAddress, hostAddress } from "./address.ts";

const WEB_URL_MAX_LENGTH = 2048;
const ALLOWED_PORTS = new Set(["", "80", "443"]);
const BLOCKED_NAME = /(?:^|\.)(?:localhost|local|internal)$|^metadata\.goog$/;

/**
 * Validates a public HTTP(S) URL used for web access. DNS and the actual connection are checked
 * by the network layer; this check covers the URL, port, credentials, and literal address.
 */
export function checkWebUrl(raw: string): URL | null {
  if (raw.length > WEB_URL_MAX_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password || !ALLOWED_PORTS.has(url.port)) return null;
  const host = webHost(url);
  if (BLOCKED_NAME.test(host)) return null;
  const literal = hostAddress(host);
  if (literal !== null && classifyAddress(literal) !== "public") return null;
  return url;
}

/**
 * The host a policy rule and the audit see: the name without a final dot or a port. Ports are only
 * ever 80 or 443 here, so another spelling of a name cannot step around a rule on it.
 */
export function webHost(url: URL): string {
  return url.hostname.replace(/\.$/, "");
}
