import { randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import type Docker from "dockerode";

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

export async function verifyWebAccessFirewall(docker: Docker, network: string, bridgeName: string, image: string): Promise<boolean> {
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
      NetworkMode: network,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true,
      Memory: 64 * 1024 * 1024,
      PidsLimit: 32,
      LogConfig: { Type: "none", Config: {} },
    },
  });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      probe.start().then(() => probe.wait()),
      new Promise<undefined>((resolve) => { deadline = setTimeout(() => resolve(undefined), 5_000); }),
    ]);
    return result?.StatusCode === 0 && !result.Error?.Message;
  } finally {
    clearTimeout(deadline);
    await probe.remove({ force: true });
  }
}
