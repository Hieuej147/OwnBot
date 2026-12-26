import { DEFAULT_FILE_FREE_SPACE_RESERVE_BYTES, fileByteSetting } from "../../../packages/contracts/src/artifacts.ts";
import { DEFAULT_EGRESS_PROBE_TIMEOUTS, type EgressProbeTimeouts } from "./egress-probe.ts";
import { DEFAULT_LIMITS, LIMIT_CEILINGS, type ComputerRuntime, type SupervisorConfig } from "./spec.ts";
import { boundedIntegerSetting as integer, parseSandboxIdleMs } from "../../../packages/contracts/src/sandbox-settings.ts";
import { parseComputerSessionLimit } from "../../../packages/contracts/src/computer-session-policy.ts";

export interface SupervisorSettings extends SupervisorConfig {
  runtime: ComputerRuntime;
  token: string;
  port: number;
  egressProbeTimeouts: EgressProbeTimeouts;
  screenKey?: string;
}

/** A pushed image by digest, or a locally built one by its image id (sha256:...): never a moving tag. */
const PINNED = /^(?:[a-z0-9][a-z0-9._\/:-]*@)?sha256:[0-9a-f]{64}$/;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
// Leave half of the caller's 60-second ensure deadline for the rest of computer provisioning.
const MAX_EGRESS_PROBE_TOTAL_MS = 30_000;

/**
 * The supervisor's settings (.env.example). Missing or weak secrets, an image not pinned by digest
 * or a limit outside its ceiling refuse to start: there is no unsafe default.
 */
export function readSupervisorSettings(env: Record<string, string | undefined>): SupervisorSettings {
  const token = env.SUPERVISOR_TOKEN ?? "";
  const masterKey = env.SUPERVISOR_MASTER_KEY ?? "";
  const screenKey = env.SANDBOX_SCREEN_KEY;
  const deployment = env.SUPERVISOR_DEPLOYMENT ?? "dev";
  const image = env.SUPERVISOR_IMAGE ?? "";
  const proxyImage = env.SUPERVISOR_PROXY_IMAGE ?? "";
  if ((env.PROVIDER_HOME_STORE ?? "local") !== "local") throw new Error("PROVIDER_HOME_STORE must be local");
  const runtime = env.SUPERVISOR_RUNTIME ?? "runc";
  if (runtime !== "runc" && runtime !== "runsc") throw new Error("SUPERVISOR_RUNTIME must be runc or runsc");
  const memberRuntime = env.SUPERVISOR_MEMBER_RUNTIME ?? "runsc";
  if (memberRuntime !== "runc" && memberRuntime !== "runsc") throw new Error("SUPERVISOR_MEMBER_RUNTIME must be runc or runsc");
  const shellIsolation = env.SANDBOX_SHELL_ISOLATION ?? "best-effort";
  if (shellIsolation !== "best-effort" && shellIsolation !== "required") {
    throw new Error("SANDBOX_SHELL_ISOLATION must be best-effort or required");
  }
  const egressDns = (env.SUPERVISOR_EGRESS_DNS ?? "").split(/[\s,]+/).filter((address) => address !== "");
  if (token.length < 32) throw new Error("SUPERVISOR_TOKEN must be at least 32 characters");
  if (masterKey.length < 32 || masterKey === token) throw new Error("SUPERVISOR_MASTER_KEY must be at least 32 characters and differ from SUPERVISOR_TOKEN");
  if (screenKey && (screenKey.length < 32 || screenKey === token || screenKey === masterKey)) {
    throw new Error("SANDBOX_SCREEN_KEY must be at least 32 characters and differ from the supervisor credentials");
  }
  if (!/^[a-z0-9-]{1,24}$/.test(deployment)) throw new Error("SUPERVISOR_DEPLOYMENT must match [a-z0-9-]{1,24}");
  if (!PINNED.test(image)) throw new Error("SUPERVISOR_IMAGE must be pinned: name@sha256:<digest> or sha256:<image id>");
  if (!PINNED.test(proxyImage)) throw new Error("SUPERVISOR_PROXY_IMAGE must be pinned: name@sha256:<digest> or sha256:<image id>");
  if (egressDns.length > 3 || egressDns.some((address) => !IPV4.test(address))) throw new Error("SUPERVISOR_EGRESS_DNS must be up to 3 IPv4 addresses");
  const { startMs: defaultStart, resultMs: defaultResult } = DEFAULT_EGRESS_PROBE_TIMEOUTS;
  const startMs = integer(env.SUPERVISOR_EGRESS_PROBE_START_TIMEOUT_MS, defaultStart, defaultStart,
    MAX_EGRESS_PROBE_TOTAL_MS - defaultResult, "SUPERVISOR_EGRESS_PROBE_START_TIMEOUT_MS");
  const resultMs = integer(env.SUPERVISOR_EGRESS_PROBE_RESULT_TIMEOUT_MS, defaultResult, defaultResult,
    MAX_EGRESS_PROBE_TOTAL_MS - startMs, "SUPERVISOR_EGRESS_PROBE_RESULT_TIMEOUT_MS");
  return {
    token,
    masterKey,
    ...(screenKey ? { screenKey } : {}),
    deployment,
    image,
    proxyImage,
    runtime,
    memberRuntime,
    shellIsolation,
    fileFreeSpaceReserveBytes: fileByteSetting(env.FILE_FREE_SPACE_RESERVE_BYTES, DEFAULT_FILE_FREE_SPACE_RESERVE_BYTES, "FILE_FREE_SPACE_RESERVE_BYTES"),
    idleMs: parseSandboxIdleMs(env.SANDBOX_IDLE_MINUTES),
    sessionCapacity: parseComputerSessionLimit(env.SANDBOX_MAX_SESSIONS),
    egressDns,
    egressProbeTimeouts: { startMs, resultMs },
    port: integer(env.SUPERVISOR_PORT, 4300, 1024, 65_535, "SUPERVISOR_PORT"),
    limits: {
      memoryBytes: integer(env.SUPERVISOR_MEMORY_MB, DEFAULT_LIMITS.memoryBytes / 1024 / 1024, 64, LIMIT_CEILINGS.memoryBytes / 1024 / 1024, "SUPERVISOR_MEMORY_MB") * 1024 * 1024,
      nanoCpus: integer(env.SUPERVISOR_CPUS, DEFAULT_LIMITS.nanoCpus / 1e9, 1, LIMIT_CEILINGS.nanoCpus / 1e9, "SUPERVISOR_CPUS") * 1e9,
      pids: integer(env.SUPERVISOR_PIDS, DEFAULT_LIMITS.pids, 32, LIMIT_CEILINGS.pids, "SUPERVISOR_PIDS"),
    },
  };
}
