import { createLocalProviderHomeStore } from "./provider-home-store.ts";
import { createPersonalProviderLogin } from "./personal-provider-login.ts";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import Docker from "dockerode";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { logEvent } from "../../../packages/contracts/src/logging/logger.ts";
import { limitIdleRequestBodies } from "../../../packages/contracts/src/request-body-idle.node.ts";
import { createMemberWebVisits } from "./member-web-visits.ts";
import { createComputerMetrics } from "./metrics.ts";
import { createComputerTunnel } from "./computer-tunnel.ts";
import { createComputerService } from "./computers.ts";
import { readSupervisorSettings } from "./config.ts";
import { createDockerEngine, verifyComputerRuntime } from "./docker-engine.ts";
import { runtimeProfile } from "./spec.ts";
import { createSupervisorApp } from "./server.ts";
import { createDockerProviderStorage } from "./provider-docker.ts";
import { createProviderRuntimeCatalog } from "./provider-runtime-catalog.ts";
import { createProviderService } from "./providers.ts";
import { createSupervisorScreens } from "./screens.ts";
import { createUpdateChecks } from "./provider-update-checks.ts";
import { createUpdateState } from "./provider-update-state.ts";
import { createWorkspaceBackups } from "./workspace-backups.ts";

/**
 * The sandbox supervisor: the only process holding the Docker socket.
 * Listens on 127.0.0.1 only; refuses to start without its token, master key and a pinned image.
 */
async function main(): Promise<void> {
  const settings = readSupervisorSettings(process.env);
  const docker = new Docker();
  const computerRuntime = runtimeProfile(settings.runtime);
  await verifyComputerRuntime(docker, computerRuntime);
  const state = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "ownbot", settings.deployment);
  const memberWebVisits = createMemberWebVisits(docker, settings.deployment, join(state, "member-web-visits"));
  const engine = createDockerEngine(docker, settings.egressProbeTimeouts, settings.fileFreeSpaceReserveBytes, computerRuntime,
    (container) => memberWebVisits.beforeRemove(container).catch(() => {}), runtimeProfile(settings.memberRuntime));
  const store = createUpdateState(join(state, "provider-updates.json"));
  const checks = createUpdateChecks(store, (id): Promise<boolean> => runtime.resolveInstalled(id).then(Boolean));
  const runtime = createProviderRuntimeCatalog((release): Promise<boolean> => storage.installed(release), undefined, {
    store, checks, discard: (release) => storage.discard(release),
  });
  const homes = createLocalProviderHomeStore(settings.deployment, engine);
  const computers = createComputerService({
    config: settings, engine, fetch, homes,
    backups: createWorkspaceBackups(join(state, "workspace-backups"), { reserveBytes: settings.fileFreeSpaceReserveBytes }),
    resolveProviderRuntime: runtime.resolveInstalled,
    prepareTeamLogin: (release): Promise<boolean> => storage.prepareTeamLogin(release),
    revokeScreen: (_botId, ownerKey) => screens.revokeControl(ownerKey),
    screenInUse: (_botId, generation, activity, ownerKey): boolean => screens.inUse(ownerKey, generation, activity),
  });
  const storage = createDockerProviderStorage(settings, engine, computers, docker, homes);
  const screens = createSupervisorScreens(settings, engine, settings.screenKey, Date.now, computers.isClosing);
  const personalProviders = createPersonalProviderLogin({
    config: settings, homes, engine, runtime, docker, listModels: storage.personalModels,
    verifyReady: storage.personalReady, saveKey: storage.personalSetKey,
  });
  const app = createSupervisorApp({
    token: settings.token,
    metrics: createComputerMetrics(docker, settings.deployment),
    computers,
    memberWebVisits,
    screens,
    personalProviders,
    providers: createProviderService(storage, runtime, { modelCacheFile: join(state, "provider-models.json") }),
    healthy: async () => {
      await engine.ping();
      return (await engine.imageExists(settings.image)) && (await engine.imageExists(settings.proxyImage));
    },
  });
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: settings.port }, () => {
    logEvent({ event: "supervisor.ready", port: settings.port, deployment: settings.deployment });
  });
  limitIdleRequestBodies(server as Server);
  if (settings.screenKey) server.on("upgrade", screens.upgrade);
  // Compose API and worker containers reach computers through this CONNECT route (supervisor-tunnel.mjs).
  server.on("connect", createComputerTunnel({ deployment: settings.deployment, token: settings.token, engine }).handle);
  const maintain = () => {
    personalProviders.reap();
    void memberWebVisits.poll().catch(() => logEvent({ event: "supervisor.member_web_visits_failed" }));
    void checks.schedule();
    void runtime.reap().catch(() => {});
  };
  maintain();
  setInterval(maintain, 60_000).unref();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    logEvent({ event: "supervisor.start_failed", error });
    process.exit(1);
  }
}
