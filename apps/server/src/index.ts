import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { z } from "zod";
import { createSecretStore, openArtifactStore } from "@ownbot/adapters";
import {
  clearUserComputerPresence, createDb, ensureSingleUser, expireInterruptedTeachSessions,
  prepareLocalOwnerSignIn, USER_COMPUTER_REMOVED_CHANNEL,
} from "@ownbot/db";
import { createApp, type AppDeps } from "./app.ts";
import { createAppAuth } from "./auth/app-auth.ts";
import { parseAuthSettings } from "./auth/settings.ts";
import { env } from "@ownbot/runner/env.ts";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import { createDbSecretRecords } from "@ownbot/runner/services/secrets.ts";
import { limitIdleRequestBodies } from "../../../packages/contracts/src/request-body-idle.node.ts";
import { shutdownServer } from "./shutdown.ts";
import { computerUpgradeAuth, createComputerSockets } from "./http/user-computer-socket.ts";
import { createScreenProxy, readScreenListener } from "./http/screen-proxy.ts";
import { createSandboxScreenService, sandboxScreenForDb } from "./services/sandbox-screen.ts";
import { sandboxLifecycle } from "@ownbot/runner/sandbox/from-env.ts";
import { createHostOwnerCheck, hostOwnerSettings } from "@ownbot/runner/executor/host-owner.ts";

export { createApp, type AppDeps } from "./app.ts";
export { shutdownServer } from "./shutdown.ts";
export { type AppAuth, createAppAuth } from "./auth/app-auth.ts";
export { type AuthSettings, parseAuthSettings } from "./auth/settings.ts";
export { oidcAccountSubject } from "./auth/better-auth.ts";
export { BOT_NAME_MAX_LENGTH, BOT_INSTRUCTIONS_MAX_LENGTH } from "@ownbot/contracts";
export { SEARCH_QUERY_MAX_LENGTH } from "./routes/search.ts";
export { USAGE_DEFAULT_RANGE_DAYS, USAGE_MAX_RANGE_DAYS } from "./routes/usage.ts";

export async function startServer(hostname?: string, overrides: Pick<AppDeps, "readyTemplateProviders" | "sendRequestsPerMinute"> = {}): Promise<void> {
  const handle = createDb();
  // Before anything else: a key that cannot serve this database stops the start.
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
  const interrupted = await expireInterruptedTeachSessions(handle.db);
  if (sandboxScreen) {
    await Promise.allSettled(interrupted.map(({ id, userId, botId, leaseId, generation, instance }) =>
      leaseId && generation !== null && instance
        ? sandboxScreen.captureTeaching({ userId, botId }, { leaseId, generation, instance }, { id, action: "discard" })
        : undefined));
  }
  const auth = createAppAuth(handle.db, authSettings);
  const publicUrl = env.publicUrl ?? (auth.mode === "providers" ? auth.settings.baseUrl : undefined);
  const computerSockets = createComputerSockets(handle.db);
  await clearUserComputerPresence(handle.db);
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
    db: handle.db, secrets, durable: true, listen: handle.listen, auth, computerSockets,
    artifactStore,
    sandbox,
    ...overrides,
    ...(sandboxScreen ? { sandboxScreen } : {}),
  });
  if (screen && listener) screen.server.listen(listener.port, "127.0.0.1", () => logEvent({ event: "server.screen_listening", port: listener.port }));

  const bindAddress = hostname ?? (process.env.NODE_ENV === "production" ? "127.0.0.1" : undefined);
  const server = serve({ fetch: app.fetch, port: env.port, hostname: bindAddress }, (info) => {
    logEvent({ event: "server.listening", port: info.port });
  });
  limitIdleRequestBodies(server as Server);
  const closeComputerSockets = computerSockets.attach(server as Server,
    publicUrl ? new URL(publicUrl).origin : undefined, computerUpgradeAuth(handle.db, auth, publicUrl));

  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    closeComputerSockets();
    void Promise.all([deviceRevocations.unlisten(), screen?.close(), shutdownServer({ server })])
      .then(() => handle.close())
      .finally(() => process.exit(0));
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isDirectRun = process.argv[1]
  ? import.meta.url === pathToFileURL(process.argv[1]).href
  : false;

if (isDirectRun) {
  void startServer();
}
