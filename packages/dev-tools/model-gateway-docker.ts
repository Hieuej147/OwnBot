import { dirname } from "node:path";

/** The pinned Node runtime image the Docker test fixtures already use. */
export const DEV_GATEWAY_IMAGE = "node:24.18.1-bookworm-slim@sha256:235600a8101ab264e117b1768e925532262668dc9b581ef1dd7d96ced463b8e7";
export const DEV_GATEWAY_CONTAINER = "ownbot-dev-model-gateway";
// Kept local because this module is also imported by the pre-install environment loader.
const PROVIDERS = ["claude", "codex", "kimi", "mistral", "copilot", "antigravity", "opencode", "pi", "inception", "deepseek", "openrouter"] as const;
const WRITABLE_HOMES = new Set(["claude", "codex", "kimi"]);
type Provider = typeof PROVIDERS[number];
const CONTAINER_SOCKET_DIR = "/run/ownbot-model";
const ACCOUNTS_DIR = "/credentials/accounts";

/** Where the development gateway keeps encrypted per-account sign-ins (ignored by git). */
export function devGatewayAccountsDir(repo: string): string {
  return `${repo}/.dev/model-gateway-accounts`;
}

/** Where development services meet the gateway when no socket path is configured. */
export function devGatewaySocket(repo: string): string {
  return `${repo}/.dev/model-gateway/gateway.sock`;
}

/** The owner's provider home volume names, the same names the supervisor gives them. */
export function ownerHomeVolumes(deployment: string): Record<Provider, string> {
  return Object.fromEntries(PROVIDERS.map((provider) => [provider, `ownbot-${deployment}-provider-home-${provider}`])) as Record<Provider, string>;
}

/**
 * The `docker run` arguments of the development gateway. The gateway runs in a container because the
 * owner's provider homes are Docker volumes. It runs as the computer user (the host user in
 * development), so both the volume files and the host socket stay readable to the right processes.
 * Secrets pass by name only, so they never appear in the process list.
 */
export function devGatewayDockerArgs(input: {
  repo: string; socketPath: string; uid: number; gid: number; homes: Partial<Record<Provider, string>>;
  /** Host directory for the encrypted per-account store; gateway sign-in stays off without its key. */
  accountsDir: string;
}): string[] {
  const mounts = Object.entries(input.homes).flatMap(([provider, volume]) => ["--volume", `${volume}:/credentials/${provider}${WRITABLE_HOMES.has(provider) ? "" : ":ro"}`]);
  return [
    "run", "--rm", "--init", "--name", DEV_GATEWAY_CONTAINER, "--network", "host", "--read-only",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--user", `${input.uid}:${input.gid}`,
    "--volume", `${input.repo}:${input.repo}:ro`, "--volume", `${dirname(input.socketPath)}:${CONTAINER_SOCKET_DIR}`,
    ...mounts, "--volume", `${input.accountsDir}:${ACCOUNTS_DIR}`, "--workdir", input.repo,
    "--env", "MODEL_GATEWAY_ENABLED", "--env", "MODEL_GATEWAY_KEY", "--env", "SANDBOX_DEPLOYMENT", "--env", "DATABASE_URL",
    "--env", "MODEL_GATEWAY_ACCOUNT_STORE_KEY", "--env", "MODEL_GATEWAY_CLAUDE_SETUP_TOKEN",
    "--env", "DB_POOL_MAX=4", "--env", `MODEL_GATEWAY_SOCKET=${CONTAINER_SOCKET_DIR}/gateway.sock`,
    "--env", `MODEL_GATEWAY_ACCOUNT_STORE_DIR=${ACCOUNTS_DIR}`,
    "--env", "NODE_OPTIONS=--experimental-transform-types",
    DEV_GATEWAY_IMAGE, "node", "apps/model-gateway/src/main.ts",
  ];
}
