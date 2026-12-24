import { randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import type Docker from "dockerode";
import type { ComputerRuntime } from "./spec.ts";

export interface EgressProbeTimeouts {
  startMs: number;
  resultMs: number;
}

export const DEFAULT_EGRESS_PROBE_TIMEOUTS: Readonly<EgressProbeTimeouts> = {
  startMs: 10_000,
  resultMs: 5_000,
};

// Adapted from Rakazo's gateway and metadata probes. See ../NOTICE.
// The forwarded canary requires a reset from our rules as positive evidence:
// an unreachable gateway and absent metadata alone do not prove installation.
const PROBE_SCRIPT = `
  const { connect } = require("node:net");
  const dial = (host, port) => new Promise((resolve) => {
    const socket = connect({ host, port, family: 4, timeout: 1800 });
    const done = (result) => { socket.destroy(); resolve(result); };
    socket.once("connect", () => done("connected"));
    socket.once("timeout", () => done("timeout"));
    socket.once("error", (error) => done(error.code));
  });
  const gateway = process.argv[1];
  Promise.all([
    dial(gateway, 22), dial(gateway, 1), dial("169.254.169.254", 80),
    dial("198.18.0.1", 4751), dial("198.18.0.1", 4752),
  ]).then(([ssh, closed, metadata, canary, adjacent]) => {
    process.exitCode = ssh === "timeout" && closed === "timeout" &&
      metadata !== "connected" && canary === "ECONNREFUSED" && adjacent === "timeout" ? 0 : 1;
  });
`;

async function withProbeTimeout<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(controller.signal),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          resolve(undefined);
          controller.abort();
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyWebAccessFirewall(
  docker: Docker, network: string, bridgeName: string, image: string,
  timeouts: Readonly<EgressProbeTimeouts> = DEFAULT_EGRESS_PROBE_TIMEOUTS,
  runtime: ComputerRuntime = "runc",
): Promise<boolean> {
  const info = await docker.getNetwork(network).inspect();
  const gateway = info.IPAM?.Config?.find((entry) => isIPv4(entry.Gateway ?? ""))?.Gateway;
  if (!gateway || info.Driver !== "bridge" || info.Internal !== false || info.EnableIPv6 !== false ||
      info.Options?.["com.docker.network.bridge.name"] !== bridgeName || !bridgeName.startsWith("ownbot-cr")) return false;

  const probe = await docker.createContainer({
    name: `ownbot-egress-probe-${randomUUID()}`,
    Image: image,
    User: "1000:1000",
    Entrypoint: ["node", "-e", PROBE_SCRIPT, gateway],
    Cmd: [],
    HostConfig: {
      Runtime: runtime,
      NetworkMode: network,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true,
      Memory: 64 * 1024 * 1024,
      // gVisor counts its own sentry threads here; 32 failed about half its starts.
      PidsLimit: 256,
      LogConfig: { Type: "none", Config: {} },
    },
  });
  try {
    // Give the socket checks their full deadline after Docker starts the container.
    const started = await withProbeTimeout(timeouts.startMs, async (abortSignal) => {
      await probe.start({ abortSignal });
      return true;
    });
    if (!started) return false;
    const result = await withProbeTimeout(timeouts.resultMs, (abortSignal) => probe.wait({ abortSignal }));
    return result?.StatusCode === 0 && !result.Error?.Message;
  } finally {
    await probe.remove({ force: true });
  }
}
