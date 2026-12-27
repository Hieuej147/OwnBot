import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { z } from "zod";
import { createSecretStore, openArtifactStore } from "@ownbot/adapters";
import {
  type DatabaseHandle, createDb, ensureSingleUser, expireInterruptedTeachSessions,
  prepareLocalOwnerSignIn, USER_COMPUTER_REMOVED_CHANNEL,
} from "@ownbot/db";
import { createApp, type AppDeps } from "./app.ts";
import { createAppAuth } from "./auth/app-auth.ts";
import { parseAuthSettings } from "./auth/settings.ts";
import { env } from "@ownbot/runner/env.ts";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import { createDbSecretRecords } from "@ownbot/runner/services/secrets.ts";
import { limitIdleRequestBodies } from "../../../packages/contracts/src/request-body-idle.node.ts";
import { API_HEALTH_WITHDRAWAL_MS, createApiDrain, shutdownServer } from "./shutdown.ts";
import { computerUpgradeAuth, createComputerSockets } from "./http/user-computer-socket.ts";
import { readComputerForwarding } from "./http/user-computer-forwarding.ts";
import { createScreenProxy, readScreenListener } from "./http/screen-proxy.ts";
import { createSandboxScreenService, sandboxScreenForDb } from "./services/sandbox-screen.ts";
import { sandboxLifecycle } from "@ownbot/runner/sandbox/from-env.ts";
import { createHostOwnerCheck, hostOwnerSettings } from "@ownbot/runner/executor/host-owner.ts";
import manifest from "../package.json" with { type: "json" };
import { startServicePresence } from "@ownbot/runner/services/service-presence.ts";
import { readMetricsPort, startMetricsServer } from "@ownbot/runner/metrics/metrics-server.ts";
import { collectApiMetrics } from "./services/metrics.ts";

export { createApp, type AppDeps } from "./app.ts";
export { shutdownServer } from "./shutdown.ts";
export { type AppAuth, createAppAuth } from "./auth/app-auth.ts";
export { type AuthSettings, parseAuthSettings } from "./auth/settings.ts";
export { oidcAccountSubject } from "./auth/better-auth.ts";
export { BOT_NAME_MAX_LENGTH, BOT_INSTRUCTIONS_MAX_LENGTH } from "@ownbot/contracts";
export { SEARCH_QUERY_MAX_LENGTH } from "./routes/search.ts";
export { USAGE_DEFAULT_RANGE_DAYS, USAGE_MAX_RANGE_DAYS } from "./routes/usage.ts";

export async function startServer(hostname?: string, overrides: Pick<AppDeps, "readyTemplateProviders" | "sendRequestsPerMinute"> = {}): Promise<void> {
  const metricsPort = readMetricsPort(process.env.METRICS_PORT);
  const computerForwarding = readComputerForwarding(process.env);
  const handle = createDb();
  let shutdown: (() => void) | undefined;
  const presence = await startServicePresence(handle.db, {
    id: crypto.randomUUID(), role: "api", version: process.env.OWNBOT_VERSION?.trim() || manifest.version,
    artifactStore: env.artifacts.store,
  }, () => shutdown?.()).catch(async (error) => {
    await handle.close();
    throw error;
  });
  try {
    shutdown = await listenServer(handle, presence, metricsPort, computerForwarding, hostname, overrides);
  } catch (error) {
    await presence.stop();
    await handle.close();
    throw error;
  }
}

async function listenServer(
  handle: DatabaseHandle,
  presence: Awaited<ReturnType<typeof startServicePresence>>,
  metricsPort: number | undefined,
  computerForwarding: ReturnType<typeof readComputerForwarding>,
  hostname: string | undefined,
  overrides: Pick<AppDeps, "readyTemplateProviders" | "sendRequestsPerMinute">,
): Promise<() => void> {
  // Before serving requests: a key that cannot serve this database stops the start.
  const secrets = createSecretStore({ records: createDbSecretRecords(handle.db), encryptionKey: env.secretsKey });
  await secrets.start();
  // No identity provider and no OWNBOT_SINGLE_USER (or the flag on a public address) stops the start here.
  const authSettings = parseAuthSettings(process.env, logEvent);
  if (authSettings.mode === "single_user") {
    await ensureSingleUser(handle.db);
    logEvent({ event: "auth.single_user" });
  } else {
    await prepareLocalOwnerSignIn(handle.db, authSettings.initialAdminEmails[0]!);
  }
  const listener = readScreenListener(process.env, env.sandbox);
  const screenDb = sandboxScreenForDb(handle.db, env.sandbox.computerMode, env.artifacts.memberFileMaxBytes);
  const sandbox = sandboxLifecycle(handle.db, env.sandbox, createHostOwnerCheck(handle.db, hostOwnerSettings()));
  const screen = listener && createScreenProxy(listener.settings, async (scope) =>
    await (scope.purpose === "terminal" ? screenDb.canUseTerminal ?? screenDb.ownsBot : screenDb.canUseComputer ?? screenDb.ownsBot)(scope) &&
    await screenDb.generation(scope) === scope.generation,
    {
      origins: authSettings.trustedOrigins,
      audit: screenDb.auditTerminal,
      auditFailed: () => logEvent({ event: "server.sandbox_terminal_audit_failed" }),
    },
  );
  const artifactStore = await openArtifactStore(env.artifacts);
  if (!artifactStore) logEvent({ event: "artifact.storage_unavailable" });
  const sandboxScreen = listener && createSandboxScreenService(screenDb, listener.settings, sandbox);
  // Replicas share durable teaching expiry jobs. Starting a peer must not interrupt a live capture.
  const interrupted = env.artifacts.store === "s3" ? [] : await expireInterruptedTeachSessions(handle.db);
  if (sandboxScreen) {
    await Promise.allSettled(interrupted.map(({ id, userId, botId, leaseId, generation, instance }) =>
      leaseId && generation !== null && instance
        ? sandboxScreen.captureTeaching({ userId, botId }, { leaseId, generation, instance }, { id, action: "discard" })
        : undefined));
  }
  const auth = createAppAuth(handle.db, authSettings);
  const publicUrl = env.publicUrl ?? (auth.mode === "providers" ? auth.settings.baseUrl : undefined);
  const computerSockets = createComputerSockets(handle.db, undefined, computerForwarding?.origin);
  const revokedComputerSchema = z.object({
    userId: z.string().uuid(), deviceId: z.string().uuid(), reason: z.enum(["removed", "device_revoked"]),
  });
  const deviceRevocations = await handle.listen(USER_COMPUTER_REMOVED_CHANNEL, (payload) => {
    try {
      const { userId, deviceId, reason } = revokedComputerSchema.parse(JSON.parse(payload));
      computerSockets.revoke(userId, deviceId, reason);
    } catch {
      logEvent({ event: "server.user_computer_revocation_invalid" });
    }
  });
  const app = createApp({
    db: handle.db, secrets, durable: true, listen: handle.listen, auth, computerSockets, computerForwarding,
    artifactStore,
    sandbox,
    ...overrides,
    ...(sandboxScreen ? { sandboxScreen } : {}),
  });
  if (!presence.valid()) throw new Error("API service registration expired during startup");
  const bindAddress = hostname ?? process.env.OWNBOT_API_BIND ?? (process.env.NODE_ENV === "production" ? "127.0.0.1" : undefined);
  if (screen && listener) screen.server.listen(listener.port, process.env.OWNBOT_API_BIND ?? "127.0.0.1", () => logEvent({ event: "server.screen_listening", port: listener.port }));

  const drain = createApiDrain((request) => app.fetch(request), () => presence.valid());
  const server = serve({
    fetch: drain.fetch,
    port: env.port, hostname: bindAddress,
  }, (info) => {
    logEvent({ event: "server.listening", port: info.port });
  });
  limitIdleRequestBodies(server as Server);
  const closeComputerSockets = computerSockets.attach(server as Server,
    publicUrl ? new URL(publicUrl).origin : undefined, computerUpgradeAuth(handle.db, auth, publicUrl));

  const closeMetrics = startMetricsServer("api", metricsPort, () => collectApiMetrics(handle.db));
  const behindBridge = Boolean(process.env.OWNBOT_API_BIND);
  const drainMs = behindBridge ? 60_000 : 0;
  const shutdown = (): void => {
    const exitCode = presence.valid() ? 0 : 1;
    const withdrawn = drain.stopAccepting(behindBridge && exitCode === 0 ? API_HEALTH_WITHDRAWAL_MS : 0);
    if (!withdrawn) return;
    void withdrawn.then(() => {
      closeComputerSockets();
      return Promise.allSettled([deviceRevocations.unlisten(), screen?.close(), shutdownServer({ server, drainMs }), closeMetrics?.()]);
    })
      .then(() => presence.stop())
      .finally(() => handle.close())
      .finally(() => process.exit(exitCode));
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return shutdown;
}

const isDirectRun = process.argv[1]
  ? import.meta.url === pathToFileURL(process.argv[1]).href
  : false;

if (isDirectRun) {
  void startServer().catch((error) => {
    logEvent({ event: "server.start_failed", error });
    process.exitCode = 1;
  });
}
