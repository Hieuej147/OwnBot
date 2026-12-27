import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { connect, isIPv4, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { logEvent } from "../../../packages/contracts/src/logging/logger.ts";
import type { DockerEngine } from "./engine.ts";
import { COMPUTER_PORT, LABEL } from "./spec.ts";

const CONNECT_TIMEOUT_MS = 5_000;
const COMPUTER_CACHE_TTL_MS = 2_000;
const TARGET = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/;

const digest = (value: string) => createHash("sha256").update(value).digest();

type Refusal = "unauthorized" | "invalid_target" | "not_a_computer" | "computer_unreachable" | "engine_unavailable";

function refuse(client: Duplex, status: 403 | 407 | 502, reason: Refusal) {
  logEvent({ event: "supervisor.computer_tunnel_refused", status, reason });
  const text = status === 403 ? "Forbidden" : status === 407 ? "Proxy Authentication Required" : "Bad Gateway";
  client.end(`HTTP/1.1 ${status} ${text}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
}

/**
 * CONNECT to a computer's API for the API and worker containers in Compose. They cannot route to a
 * computer's bridge, while the supervisor runs in the host network and already reaches it. Only the
 * supervisor token opens a tunnel, and only to the endpoint of a running computer of this deployment.
 */
export function createComputerTunnel(options: {
  deployment: string;
  /** The supervisor token: the same secret as its HTTP API. */
  token: string;
  engine: Pick<DockerEngine, "listContainers" | "inspectContainer">;
  /** For tests: where an accepted target is dialed. */
  dial?: (host: string, port: number) => Socket;
}) {
  const expected = digest(`Bearer ${options.token}`);
  const computerLabels = { [LABEL.managed]: "true", [LABEL.deployment]: options.deployment, [LABEL.kind]: "computer" };
  const dial = options.dial ?? ((host: string, port: number) => connect({ host, port }));
  let cache: { byIp: Map<string, string>; expiresAt: number } | undefined;
  let refresh: Promise<Map<string, string>> | undefined;

  async function inspectComputerIp(name: string): Promise<string | null> {
    const found = await options.engine.inspectContainer(name);
    if (!found?.running || found.labels[LABEL.managed] !== "true" ||
      found.labels[LABEL.deployment] !== options.deployment || found.labels[LABEL.kind] !== "computer") return null;
    return found.ip;
  }

  function refreshComputers(): Promise<Map<string, string>> {
    return refresh ??= (async () => {
      const byIp = new Map<string, string>();
      for (const { name, state } of await options.engine.listContainers(computerLabels)) {
        if (state !== "running") continue;
        const ip = await inspectComputerIp(name);
        if (ip) byIp.set(ip, name);
      }
      cache = { byIp, expiresAt: performance.now() + COMPUTER_CACHE_TTL_MS };
      return byIp;
    })().finally(() => {
      refresh = undefined;
    });
  }

  async function isRunningComputer(host: string): Promise<boolean> {
    let name = cache && performance.now() < cache.expiresAt ? cache.byIp.get(host) : undefined;
    name ??= (await refreshComputers()).get(host);
    // A container may stop or lose its IP while the index is being built or reused.
    return name !== undefined && await inspectComputerIp(name) === host;
  }

  return {
    /** The supervisor server's `connect` listener. */
    handle(request: IncomingMessage, client: Duplex, head: Buffer): void {
      client.on("error", () => client.destroy());
      const auth = request.headers["proxy-authorization"];
      if (typeof auth !== "string" || !timingSafeEqual(digest(auth), expected)) return refuse(client, 407, "unauthorized");
      const target = TARGET.exec(request.url ?? "");
      if (!target || !isIPv4(target[1]!) || Number(target[2]) !== COMPUTER_PORT) return refuse(client, 403, "invalid_target");
      const host = target[1]!;
      void isRunningComputer(host).then((allowed) => {
        if (!allowed) return refuse(client, 403, "not_a_computer");
        if (client.destroyed) return;
        const upstream = dial(host, COMPUTER_PORT);
        let connected = false;
        const timer = setTimeout(() => upstream.destroy(), CONNECT_TIMEOUT_MS);
        upstream.once("connect", () => {
          clearTimeout(timer);
          connected = true;
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          upstream.pipe(client).pipe(upstream);
        });
        upstream.on("error", () => upstream.destroy());
        upstream.once("close", () => {
          clearTimeout(timer);
          if (connected) client.destroy();
          else refuse(client, 502, "computer_unreachable");
        });
        client.once("close", () => upstream.destroy());
      }, () => refuse(client, 502, "engine_unavailable"));
    },
  };
}
