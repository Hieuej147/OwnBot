import { dirname } from "node:path";

/** The pinned Node runtime image the Docker test fixtures already use. */
export const DEV_GATEWAY_IMAGE = "node:24.18.1-bookworm-slim@sha256:235600a8101ab264e117b1768e925532262668dc9b581ef1dd7d96ced463b8e7";
export const DEV_GATEWAY_CONTAINER = "ownbot-dev-model-gateway";
const CONTAINER_SOCKET_DIR = "/run/ownbot-model";

/** Where development services meet the gateway when no socket path is configured. */
export function devGatewaySocket(repo: string): string {
  return `${repo}/.dev/model-gateway/gateway.sock`;
}

/** The owner's provider home volume names, the same names the supervisor gives them. */
export function ownerHomeVolumes(deployment: string): Record<"claude" | "codex", string> {
  return {
    claude: `ownbot-${deployment}-provider-home-claude`,
    codex: `ownbot-${deployment}-provider-home-codex`,
  };
}

/**
 * The `docker run` arguments of the development gateway. The gateway runs in a container because the
 * owner's provider homes are Docker volumes. It runs as the computer user (the host user in
 * development), so both the volume files and the host socket stay readable to the right processes.
 * Secrets pass by name only, so they never appear in the process list.
 */
export function devGatewayDockerArgs(input: {
  repo: string; socketPath: string; uid: number; gid: number; homes: Partial<Record<"claude" | "codex", string>>;
}): string[] {
  const mounts = Object.entries(input.homes).flatMap(([provider, volume]) => ["--volume", `${volume}:/credentials/${provider}`]);
  return [
    "run", "--rm", "--init", "--name", DEV_GATEWAY_CONTAINER, "--network", "host", "--read-only",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--user", `${input.uid}:${input.gid}`,
    "--volume", `${input.repo}:${input.repo}:ro`, "--volume", `${dirname(input.socketPath)}:${CONTAINER_SOCKET_DIR}`,
    ...mounts, "--workdir", input.repo,
    "--env", "MODEL_GATEWAY_ENABLED", "--env", "MODEL_GATEWAY_KEY", "--env", "SANDBOX_DEPLOYMENT", "--env", "DATABASE_URL",
    "--env", "DB_POOL_MAX=4", "--env", `MODEL_GATEWAY_SOCKET=${CONTAINER_SOCKET_DIR}/gateway.sock`,
    "--env", "NODE_OPTIONS=--experimental-transform-types",
    DEV_GATEWAY_IMAGE, "node", "apps/model-gateway/src/main.ts",
  ];
}
