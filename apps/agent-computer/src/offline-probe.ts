import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

type Answer = "accepted" | "refused" | "silent";

/** How host:port answers a TCP connection: accepted, refused, or silent (timeout or no route). */
function attempt(host: string, port: number): Promise<Answer> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 1_500 });
    const done = (result: Answer) => {
      socket.destroy();
      resolve(result);
    };
    socket.on("connect", () => done("accepted"));
    socket.on("timeout", () => done("silent"));
    socket.on("error", (error: NodeJS.ErrnoException) => done(error.code === "ECONNREFUSED" ? "refused" : "silent"));
  });
}

// A Kubernetes policy engine may enforce a new pod's NetworkPolicy a few seconds after the pod starts.
const KUBERNETES_POLICY_ROUNDS = 30;

/**
 * The computer has no direct route out: a public address and the network's gateway (the host) are
 * not reachable; its only way out is its own egress proxy. Checked at startup; the worker
 * refuses a computer that is not (prepare).
 *
 * Docker: a refusal is an answer, so that host is reachable. Kubernetes: policy engines such as
 * kube-router reject denied packets, which also reads as a refusal. Each Kubernetes probe therefore
 * targets a listening service (public resolvers, the kubelet, the API server), and only an accepted
 * connection proves a route. The probes repeat for up to about 30 seconds while the policy is applied.
 */
export async function computerOffline(network: { gateway: string | null; nodeIp?: string; pause?: () => Promise<unknown> }): Promise<boolean> {
  const { gateway, nodeIp, pause = () => delay(1_000) } = network;
  if (!nodeIp) {
    const probes = [attempt("1.1.1.1", 443), attempt("8.8.8.8", 53), ...(gateway ? [attempt(gateway, 22), attempt(gateway, 4300)] : [])];
    return (await Promise.all(probes)).every((answer) => answer === "silent");
  }
  for (let round = 1; ; round++) {
    const probes = [attempt("1.1.1.1", 443), attempt("8.8.8.8", 53), attempt(nodeIp, 10250), attempt(nodeIp, 6443),
      ...(gateway ? [attempt(gateway, 10250)] : [])];
    if ((await Promise.all(probes)).every((answer) => answer !== "accepted")) return true;
    if (round === KUBERNETES_POLICY_ROUNDS) return false;
    await pause();
  }
}
