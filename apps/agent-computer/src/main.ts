import { accessSync, constants, lstatSync, openSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { SANDBOX_EGRESS_PROXY_HOST, SANDBOX_EGRESS_PROXY_PORT, SANDBOX_WORKSPACE, TEAM_COMPUTER_BOTS, TEAM_COMPUTER_SHARED } from "../../../packages/contracts/src/sandbox.ts";
import { createAuthorityCheck } from "./authority.ts";
import { hardenProcess, loadGuard } from "./guard.ts";
import { agentCatalog, loadAgentCatalog } from "./agent-stdio.ts";
import { readyFields, createComputerServer, type ComputerDesktop } from "./server.ts";
import { parseComputerSessionLimit } from "../../../packages/contracts/src/computer-session-policy.ts";
import type { ScreenMode } from "../../../packages/contracts/src/sandbox-screen.ts";
import { createWorkspace } from "./workspace.ts";
import { isSameMountedDirectory } from "./team-mount.ts";
import { readBootstrapKey } from "./bootstrap-key.ts";
import { connectDesktop } from "./desktop.ts";
import { probeShellIsolation } from "./shell.ts";
import { ensureTerminalRunDirectory } from "./terminal.ts";

const PORT = 4100;

/** One line on stderr for the operator (Docker's bounded log); never a token or a path the model gave. */
function log(event: string, fields: Record<string, unknown> = {}, written?: () => void): void {
  process.stderr.write(`${JSON.stringify({ event, ...fields })}\n`, written);
}

/** The default gateway of this network namespace, from /proc/net/route; null when there is none. */
function defaultGateway(): string | null {
  for (const line of readFileSync("/proc/net/route", "utf8").split("\n").slice(1)) {
    const [, destination, gateway] = line.trim().split(/\s+/);
    if (destination !== "00000000" || !gateway) continue;
    const value = Number.parseInt(gateway, 16);
    return [value & 255, (value >> 8) & 255, (value >> 16) & 255, (value >> 24) & 255].join(".");
  }
  return null;
}

/** Whether a TCP connection to host:port fails without an answer from it (timeout or no route). */
function blocked(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 1_500 });
    const done = (result: boolean) => {
      socket.destroy();
      resolve(result);
    };
    socket.on("connect", () => done(false));
    socket.on("timeout", () => done(true));
    // A refusal is an answer: that host is reachable.
    socket.on("error", (error: NodeJS.ErrnoException) => done(error.code !== "ECONNREFUSED"));
  });
}

/** Whether a TCP connection to host:port is accepted (bounded). */
function reachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 1_500 });
    const done = (result: boolean) => {
      socket.destroy();
      resolve(result);
    };
    socket.on("connect", () => done(true));
    socket.on("timeout", () => done(false));
    socket.on("error", () => done(false));
  });
}

/**
 * The computer has no direct route out: a public address and the network's gateway (the host) are
 * not reachable; its only way out is its own egress proxy. Checked at startup; the worker
 * refuses a computer that is not (prepare).
 */
async function offline(): Promise<boolean> {
  const gateway = defaultGateway();
  const probes = [blocked("1.1.1.1", 443), blocked("8.8.8.8", 53), ...(gateway ? [blocked(gateway, 22), blocked(gateway, 4300)] : [])];
  return (await Promise.all(probes)).every(Boolean);
}

async function main(): Promise<void> {
  // The guard first: nothing secret is read before this process is not dumpable. No fallback.
  const guard = loadGuard(process.env.OWNBOT_GUARD_MODULE || undefined);
  hardenProcess(guard);
  const token = await readBootstrapKey();
  const botId = process.env.OWNBOT_BOT_ID ?? "";
  const generation = Number(process.env.OWNBOT_GENERATION ?? "");
  if (!/^[0-9a-f]{64}$/.test(token) || !/^[0-9a-f-]{36}$/.test(botId) || !Number.isInteger(generation) || generation < 1) {
    throw new Error("a token on stdin, OWNBOT_BOT_ID and OWNBOT_GENERATION are required");
  }
  const managed = process.env.OWNBOT_MANAGED_DESKTOP === "1";
  if (managed && lstatSync(`${SANDBOX_WORKSPACE}/.browser-profiles`, { throwIfNoEntry: false })) {
    // The legacy directory was writable by the bot. An operator must quarantine it before upgrading.
    log("computer.legacy_browser_profile_present");
    process.exit(1);
  }
  const rootFd = openSync(SANDBOX_WORKSPACE, constants.O_RDONLY | constants.O_DIRECTORY);
  const team = process.env.OWNBOT_TEAM_COMPUTER === "1";
  if (team) {
    if (!isSameMountedDirectory(rootFd, SANDBOX_WORKSPACE, `${TEAM_COMPUTER_BOTS}/${botId}`)) throw new Error("Team workspace mount is invalid");
    if (process.env.OWNBOT_TEAM_SHARED === "1") accessSync(TEAM_COMPUTER_SHARED, constants.R_OK | constants.W_OK | constants.X_OK);
  }
  const workspace = createWorkspace(guard, rootFd);
  ensureTerminalRunDirectory();
  const shellIsolation = probeShellIsolation();
  const isOffline = process.env.OWNBOT_WEB_ACCESS !== "true" && await offline();
  // The supervisor starts the desktop on first use, then asks this process to attach to it.
  let screen: Record<ScreenMode, string> | undefined;
  let attaching: Promise<boolean> | undefined;
  let lost: (() => void) | undefined;
  const desktop: ComputerDesktop | undefined = managed ? {
    screen: () => screen,
    attach: () => attaching ??= connectDesktop(token, () => {
      // Not restarted in place: later desktop operations fail and the server retires this computer.
      screen = undefined;
      attaching = Promise.resolve(false);
      log("computer.desktop_exited", {});
      lost?.();
    }, (browserExit) => log("computer.chromium_exited", browserExit)).then((modes) => {
      screen = modes;
      return true;
    }, () => {
      log("computer.desktop_not_ready", {});
      return false;
    }),
    onLost: (listener) => { lost = listener; },
  } : undefined;
  const server = createComputerServer({
    sessionCapacity: parseComputerSessionLimit(process.env.SANDBOX_MAX_SESSIONS),
    token,
    workspace,
    checkAuthority: createAuthorityCheck({ token, botId, generation }),
    // The proxy is checked on every call: a computer whose proxy is gone is offline, and refused.
    health: async () => ({
      ready: true, guard: guard.isDumpable() === 0, offline: isOffline, shellIsolation,
      proxy: await reachable(SANDBOX_EGRESS_PROXY_HOST, SANDBOX_EGRESS_PROXY_PORT), workspace: true,
      ...(screen ? { desktop: true } : {}),
      ...(team ? { teamWorkspace: true as const, teamIsolation: true as const } : {}),
    }),
    ...(desktop ? { desktop } : {}),
    retire: () => process.exit(1),
    ...(process.env.OWNBOT_SANDBOX_PROFILE === "agent" ? {
      agent: { catalog: agentCatalog(loadAgentCatalog("/opt/ownbot/agent-catalog.json"), process.env) },
    } : {}),
  });
  server.listen(PORT, "0.0.0.0", () => log("computer.ready", { ...readyFields(isOffline, process.uptime()), shellIsolation }));
  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((error: unknown) => {
  // Fail closed: no guard, no kernel support, no workspace or no token means no computer.
  log("computer.start_failed", { errorName: error instanceof Error ? error.name : typeof error });
  process.exit(1);
});
