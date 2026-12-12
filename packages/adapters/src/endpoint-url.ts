import { classifyAddress, hostAddress } from "./address.ts";

/** Longest endpoint URL a bot may store, in UTF-16 code units (before normalization). */
export const ENDPOINT_URL_MAX_LENGTH = 2048;

export type EndpointUrlRefusal =
  | "too_long"
  | "invalid_url"
  | "scheme_not_allowed"
  | "credentials_not_allowed"
  | "fragment_not_allowed"
  | "query_not_allowed"
  | "address_not_allowed"
  | "origin_not_allowed";

export type EndpointUrlVerdict = { ok: true; url: string } | { ok: false; reason: EndpointUrlRefusal };

/**
 * The static rules of a remote agent endpoint, checked when a bot stores it
 * and again before every dial: http(s) only, no credentials, no fragment, never an address no
 * opt-in reaches, and an origin (scheme, host, port) the operator lists exactly. Returns the
 * normalized URL. Resolving the host is the dial's job (guarded-http).
 */
export function checkEndpointUrl(raw: string, allowedOrigins: ReadonlySet<string>): EndpointUrlVerdict {
  if (raw.length > ENDPOINT_URL_MAX_LENGTH) return { ok: false, reason: "too_long" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "scheme_not_allowed" };
  if (url.username || url.password) return { ok: false, reason: "credentials_not_allowed" };
  // An empty fragment ("…#") parses to an empty hash: any "#" is refused.
  if (url.hash || raw.includes("#")) return { ok: false, reason: "fragment_not_allowed" };
  const address = hostAddress(url.hostname);
  if (address !== null && classifyAddress(address) === "never") return { ok: false, reason: "address_not_allowed" };
  if (!allowedOrigins.has(url.origin)) return { ok: false, reason: "origin_not_allowed" };
  return { ok: true, url: url.toString() };
}

/**
 * A remote agent endpoint a person enters in the UI, as OpenBot accepts one (owner decision
 * 2026-12-06): any public https URL, with no origin list. An address literal outside the public
 * internet, or plain http, needs its origin in `privateOrigins` (REMOTE_AGENT_PRIVATE_ORIGINS).
 * The dial still resolves the host through guarded-http, which refuses private addresses for an
 * origin not listed there, so a public name that resolves inside the network is refused too.
 */
export function checkRemoteAgentEndpoint(raw: string, privateOrigins: ReadonlySet<string>): EndpointUrlVerdict {
  let origin: string;
  try {
    origin = new URL(raw).origin;
  } catch {
    return { ok: false, reason: raw.length > ENDPOINT_URL_MAX_LENGTH ? "too_long" : "invalid_url" };
  }
  const verdict = checkEndpointUrl(raw, new Set([origin]));
  if (!verdict.ok || privateOrigins.has(origin)) return verdict;
  const url = new URL(verdict.url);
  const address = hostAddress(url.hostname);
  const loopbackName = url.hostname === "localhost" || url.hostname.endsWith(".localhost");
  if (loopbackName || (address !== null && classifyAddress(address) !== "public")) return { ok: false, reason: "address_not_allowed" };
  if (url.protocol !== "https:") return { ok: false, reason: "scheme_not_allowed" };
  return verdict;
}

/**
 * An origin list such as REMOTE_AGENT_PRIVATE_ORIGINS or MCP_ORIGINS (named `name` in errors),
 * comma-separated, each an http(s) origin with no path, query, fragment or credentials. Unset
 * or empty allows none. Throws on an entry that is not such an origin, so a typo fails the start
 * instead of opening something else.
 */
export function parseAllowedOrigins(raw: string | undefined, name = "origin list"): ReadonlySet<string> {
  const origins = new Set<string>();
  for (const entry of (raw ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new Error(`${name}: "${entry}" is not a URL`);
    }
    const bare = !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash && !entry.includes("#");
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !bare) {
      throw new Error(`${name}: "${entry}" is not an http(s) origin`);
    }
    origins.add(url.origin);
  }
  return origins;
}
