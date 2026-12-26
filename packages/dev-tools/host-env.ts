import { readFileSync, statSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { devGatewaySocket } from "./model-gateway-docker.ts";

const rootEnv = new URL("../../.env", import.meta.url);
const legacyServerEnv = new URL("../../apps/server/.env", import.meta.url);
const legacySupervisorEnv = new URL("../../apps/supervisor/.env", import.meta.url);
const exists = (file: URL): boolean => statSync(file, { throwIfNoEntry: false }) !== undefined;
const supervisorOnly = (name: string): boolean => name.startsWith("SUPERVISOR_");

function findHostEnvFile(): URL | undefined {
  return [rootEnv, legacyServerEnv].find(exists);
}

export function readHostEnvValue(name: string): string | undefined {
  const file = findHostEnvFile();
  return file ? parseEnv(readFileSync(file, "utf8"))[name] : undefined;
}

function loadSelectedEnv(file: URL, allowed: (name: string) => boolean): void {
  for (const [name, value] of Object.entries(parseEnv(readFileSync(file, "utf8")))) {
    if (allowed(name) && process.env[name] === undefined) process.env[name] = value;
  }
}

export function loadHostEnv(): void {
  const file = findHostEnvFile();
  if (file) loadSelectedEnv(file, (name) => !supervisorOnly(name));
  // The production socket directory needs root; development services meet the gateway in the checkout.
  if (process.env.MODEL_GATEWAY_ENABLED === "true" && !process.env.MODEL_GATEWAY_SOCKET) {
    process.env.MODEL_GATEWAY_SOCKET = devGatewaySocket(fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, ""));
  }
}

export function loadSupervisorEnv(): void {
  if (exists(rootEnv)) loadSelectedEnv(rootEnv, (name) => supervisorOnly(name) || name === "SANDBOX_SCREEN_KEY" ||
    name === "SANDBOX_MAX_SESSIONS" || name === "SANDBOX_SHELL_ISOLATION" || name === "FILE_FREE_SPACE_RESERVE_BYTES" || name === "PROVIDER_HOME_STORE" ||
    name === "MODEL_GATEWAY_ENABLED");
  if (exists(legacySupervisorEnv)) loadEnvFile(legacySupervisorEnv);
}
