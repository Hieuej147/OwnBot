// Adapted from Rakazo (apps/api/src/screen-proxy.ts), Apache-2.0. Modified by OwnBot contributors.
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import { isLoopbackHttpUrl } from "@ownbot/adapters";
import { isScreenAsset, TERMINAL_SESSION_MS } from "@ownbot/contracts";
import { relayScreenSocket, screenAsset, screenSocketHandshake, writeScreenResponse } from "../../../../packages/contracts/src/screen-relay.node.ts";
import { type ScreenClaims, signScreenToken, verifyScreenToken } from "../../../../packages/contracts/src/screen-token.node.ts";
import type { SandboxScreenSettings } from "../services/sandbox-screen.ts";

type TerminalClaim = Extract<ScreenClaims, { purpose: "terminal" }>;
type ScreenScope = TerminalClaim | Extract<ScreenClaims, { purpose: "relay" }>;

export function createScreenProxy(
  settings: SandboxScreenSettings,
  canRelay: (scope: ScreenScope) => Promise<boolean>,
  terminal?: {
    origins: readonly string[];
    audit(claim: TerminalClaim, action: "open" | "close"): Promise<void>;
    auditFailed?(): void;
  },
) {
  const scope = async (path: string, upgrade: boolean) => {
    const parsed = /^\/screen\/([A-Za-z0-9_.-]{1,1068})\/([^?]+)(?:\?[^#]*)?$/.exec(path);
    if (!parsed?.[1] || !parsed[2]) return null;
    const [token, asset] = [parsed[1], parsed[2]];
    if (upgrade ? asset !== "websockify" : !isScreenAsset(asset)) return null;
    const claim = verifyScreenToken(settings.key, token);
    if (claim?.purpose !== "relay" || !await canRelay(claim)) return null;
    const remaining = claim.expiresAt - Date.now();
    if (remaining <= 0) return null;
    const destination = new URL(`/computers/${claim.botId}/screen`, settings.supervisorUrl);
    if (!upgrade) destination.searchParams.set("asset", asset);
    return { destination, asset, claim, authorization: `Bearer ${token}`, signal: AbortSignal.timeout(remaining) };
  };
  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 5_000, requestTimeout: 10_000 }, (req, res) => {
    const origin = settings.origin;
    const headers = {
      "content-security-policy": `sandbox allow-scripts allow-pointer-lock; default-src 'none'; script-src 'unsafe-inline' ${origin}; style-src 'unsafe-inline'; img-src data: blob:; connect-src ${origin.replace(/^http/, "ws")}`,
      "access-control-allow-origin": "*",
      "cache-control": "no-store, no-transform",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    };
    const reject = (status: number) => {
      if (res.headersSent) res.destroy();
      else res.writeHead(status, headers).end();
    };
    if (req.method !== "GET") return reject(404);
    void scope(req.url ?? "", false).then(async (endpoint) => {
      if (!endpoint) return reject(404);
      const disconnected = new AbortController();
      if (res.destroyed) return;
      res.once("close", () => disconnected.abort());
      const response = await screenAsset(endpoint.destination, endpoint.asset, {
        authorization: endpoint.authorization, signal: AbortSignal.any([endpoint.signal, disconnected.signal]),
      });
      await writeScreenResponse(res, response, headers);
    }).catch(() => reject(502));
  });
  const closing = new AbortController();
  const used = new Set<string>();
  const terminalAudits = new Set<Promise<void>>();
  function relayLifetime(claim: ScreenScope, socket: Duplex, deadline: AbortSignal) {
    const access = new AbortController();
    let checking = false;
    const timer = setInterval(() => {
      if (checking) return;
      checking = true;
      void canRelay(claim).then((allowed) => {
        if (!allowed) access.abort();
      }, () => access.abort()).finally(() => { checking = false; });
    }, 1_000);
    timer.unref();
    socket.once("close", () => clearInterval(timer));
    return AbortSignal.any([deadline, closing.signal, access.signal]);
  }
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const reject = () => {
      if (!socket.destroyed) socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    };
    const token = /^\/screen\/([A-Za-z0-9_.-]{1,1068})\/terminal$/.exec(req.url ?? "")?.[1];
    if (token) {
      if (!terminal || (req.headers.origin !== undefined && !terminal.origins.includes(req.headers.origin)) ||
          !screenSocketHandshake(req)) return reject();
      const claim = verifyScreenToken(settings.key, token);
      if (claim?.purpose !== "terminal") return reject();
      void canRelay(claim).then((allowed) => {
        const remaining = claim.expiresAt - Date.now();
        if (!allowed || remaining <= 0 || used.has(claim.sessionId) || socket.destroyed || closing.signal.aborted) return reject();
        used.add(claim.sessionId);
        setTimeout(() => used.delete(claim.sessionId), remaining).unref();
        const destination = new URL(`/computers/${claim.botId}/terminal`, settings.supervisorUrl);
        const authorization = `Bearer ${signScreenToken(settings.key, { ...claim, purpose: "terminal-relay" })}`;
        const disconnected = new Promise<void>((resolve) => socket.once("close", resolve));
        relayScreenSocket(req, socket, head, destination, authorization,
          relayLifetime(claim, socket, AbortSignal.timeout(TERMINAL_SESSION_MS)), () => {
            const opened = terminal.audit(claim, "open");
            const audited = opened.then(() => disconnected).then(() => terminal.audit(claim, "close"))
              .catch(() => terminal.auditFailed?.()).finally(() => { terminalAudits.delete(audited); });
            terminalAudits.add(audited);
            return opened;
          });
      }).catch(reject);
      return;
    }
    // A sandboxed noVNC page has an opaque origin. A non-browser client may omit Origin.
    if (req.headers.origin !== undefined && req.headers.origin !== "null") return reject();
    void scope(req.url ?? "", true).then((endpoint) => {
      if (!endpoint || socket.destroyed || closing.signal.aborted) return reject();
      relayScreenSocket(req, socket, head, endpoint.destination, endpoint.authorization,
        relayLifetime(endpoint.claim, socket, endpoint.signal));
    }).catch(reject);
  });
  return { server, close: async () => {
    closing.abort();
    server.close();
    server.closeAllConnections();
    await Promise.allSettled(terminalAudits);
  } };
}

export function readScreenListener(
  source: Record<string, string | undefined>,
  sandbox: { provider: string; supervisorUrl?: string; supervisorToken?: string; deployment: string },
): { settings: SandboxScreenSettings; port: number } | undefined {
  const key = source.SANDBOX_SCREEN_KEY;
  if (!key) return undefined;
  if (key.length < 32 || key === sandbox.supervisorToken) throw new Error("SANDBOX_SCREEN_KEY must be at least 32 characters and differ from the supervisor token");
  if (sandbox.provider !== "docker" || !sandbox.supervisorUrl || !isLoopbackHttpUrl(sandbox.supervisorUrl)) {
    throw new Error("SANDBOX_SCREEN_KEY requires the Docker sandbox and a loopback supervisor URL");
  }
  const port = Number(source.SANDBOX_SCREEN_PORT || 4301);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("SANDBOX_SCREEN_PORT must be a port from 1024 to 65535");
  const origin = new URL(source.SANDBOX_SCREEN_ORIGIN || `http://127.0.0.1:${port}`);
  if (origin.href !== `${origin.origin}/` ||
      (origin.protocol !== "https:" && !(origin.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname)))) {
    throw new Error("SANDBOX_SCREEN_ORIGIN must be an HTTPS origin or a local HTTP origin");
  }
  if (source.NODE_ENV === "production") {
    const appOrigins = [source.BETTER_AUTH_URL, source.OWNBOT_PUBLIC_URL]
      .filter((url): url is string => Boolean(url))
      .map((url) => new URL(url).origin);
    if (origin.protocol !== "https:" || appOrigins.length === 0 || appOrigins.some((appOrigin) => appOrigin !== origin.origin)) {
      throw new Error("SANDBOX_SCREEN_ORIGIN in production must use HTTPS and equal the app origin");
    }
  }
  return { settings: { key, origin: origin.origin, supervisorUrl: sandbox.supervisorUrl, deployment: sandbox.deployment }, port };
}
