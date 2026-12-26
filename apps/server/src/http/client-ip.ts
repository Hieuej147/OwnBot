// Adapted from Rakazo (apps/api/src/http/client-ip.ts), Apache-2.0. Modified by OwnBot contributors.
import { BlockList, isIP, SocketAddress } from "node:net";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context, MiddlewareHandler } from "hono";

export const CLIENT_IP_HEADER = "x-ownbot-client-ip";

declare module "hono" {
  interface ContextVariableMap {
    clientIp: string | undefined;
  }
}

export function socketPeer(c: Context): string | undefined {
  try { return getConnInfo(c).remote.address; }
  catch { return undefined; } // In-process requests have no socket.
}

function parseIp(value: string): string | undefined {
  let address = value.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(address);
  if (bracketed) address = bracketed[1]!;
  else if (/^[\d.]+:\d+$/.test(address)) address = address.slice(0, address.lastIndexOf(":"));
  const family = isIP(address);
  if (family === 4) return address;
  if (family !== 6) return undefined;
  const canonical = new SocketAddress({ address, family: "ipv6" }).address;
  return canonical.startsWith("::ffff:") ? canonical.slice(7) : canonical;
}

/** Only the socket peer and trusted hops can vouch for the next address in the chain. */
export function clientIpMiddleware(env: NodeJS.ProcessEnv = process.env): MiddlewareHandler {
  const header = env.CLIENT_IP_HEADER?.trim() || "x-forwarded-for";
  const configured = env.TRUSTED_PROXIES?.split(/[\s,]+/).filter(Boolean);
  // Caddy shares the host network. Trusting its other interfaces would trust direct clients.
  const peers = configured?.length ? configured : ["127.0.0.1", "::1"];
  const ranges = new BlockList();
  for (const entry of peers) {
    if (entry === "none") continue;
    const [address = "", prefix, extra] = entry.split("/");
    const version = isIP(address);
    const family = version === 6 ? "ipv6" : "ipv4";
    if (version && prefix === undefined) ranges.addAddress(address, family);
    else if (version && extra === undefined && /^\d+$/.test(prefix ?? "") && Number(prefix) <= (version === 6 ? 128 : 32)) {
      ranges.addSubnet(address, Number(prefix), family);
    } else throw new Error(`Invalid TRUSTED_PROXIES entry: ${entry}`);
  }
  const trusted = (ip: string) => ranges.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");
  return async (c, next) => {
    const peer = parseIp(socketPeer(c) ?? "");
    let address = peer;
    const forwarded = peer && trusted(peer) ? c.req.header(header) : undefined;
    if (forwarded) {
      for (const hop of forwarded.split(",").reverse()) {
        address = parseIp(hop);
        if (!address || !trusted(address)) break;
      }
    }
    c.set("clientIp", address ?? peer);
    await next();
  };
}

/** Better Auth sees only the address resolved by this server. */
export function withClientIp(request: Request, ip: string | undefined): Request {
  if (!ip && !request.headers.has(CLIENT_IP_HEADER)) return request;
  const headers = new Headers(request.headers);
  headers.delete(CLIENT_IP_HEADER);
  if (ip) headers.set(CLIENT_IP_HEADER, ip);
  return new Request(request, { headers });
}
