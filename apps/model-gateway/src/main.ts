import { chmod, lstat, readFile, unlink } from "node:fs/promises";
import { connect } from "node:net";
import { ModelGatewayProviderSchema } from "@ownbot/contracts";
import { createDb, authorizePersonalGatewayAccount, authorizeOwnerProviderRun, authorizeOwnerProviderProbe, withOwnerProviderRefreshLease } from "@ownbot/db";
import { modelGatewaySettings } from "@ownbot/runner/executor/model-gateway.ts";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import { createAccountStore } from "./account-store.ts";
import { createGatewaySignIn } from "./gateway-sign-in.ts";
import { createModelGateway } from "./gateway.ts";
import { ownerCredentials, personalCredentials } from "./credentials.ts";

async function main() {
  const settings = modelGatewaySettings();
  if (!settings) throw new Error("Model gateway is disabled");
  const tls = settings.url ? {
    key: await readFile("/run/ownbot-gateway-tls/tls.key"),
    cert: await readFile("/run/ownbot-gateway-tls/tls.crt"),
  } : undefined;
  const { db, close } = createDb();
  const accountStore = createAccountStore(db, settings);
  if (!accountStore && process.env.MODEL_GATEWAY_ACCOUNT_STORE_DIR) {
    logEvent({ event: "model_gateway.account_store_failed", code: "invalid_store_key" });
  }
  const credentials = ownerCredentials(Object.fromEntries(ModelGatewayProviderSchema.options.map((provider) => [provider, `/credentials/${provider}`])),
    (provider, refresh) => withOwnerProviderRefreshLease(db, provider, refresh));
  const server = createModelGateway({
    ...settings, tls, credentials, authorize: (claims, admit) => authorizeOwnerProviderRun(db, claims, admit),
    authorizeProbe: (claims) => authorizeOwnerProviderProbe(db, claims),
    ...(accountStore ? {
      accountSignIn: createGatewaySignIn(accountStore, { claudeSetupToken: process.env.MODEL_GATEWAY_CLAUDE_SETUP_TOKEN === "true" }),
      personal: {
        credentials: personalCredentials(accountStore),
        authorizeCatalog: (claims) => authorizePersonalGatewayAccount(db, claims),
        rejectClaudeToken: (userId, revision) => accountStore.disconnect({ userId, provider: "claude" }, revision),
      },
    } : {}),
  });
  if (settings.url) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject).listen(Number(settings.url!.port || 443), "0.0.0.0", resolve);
    });
  } else {
    const socket = await lstat(settings.socketPath).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    if (socket) {
      if (!socket.isSocket()) throw new Error("Model gateway socket path is occupied");
      await new Promise<void>((resolve, reject) => {
        const active = connect(settings.socketPath);
        active.once("connect", () => {
          active.destroy();
          reject(new Error("Model gateway socket is already in use"));
        });
        active.once("error", (error: NodeJS.ErrnoException) => {
          if (error.code === "ECONNREFUSED") resolve();
          else reject(error);
        });
      });
      await unlink(settings.socketPath);
    }
    process.umask(0o077);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject).listen(settings.socketPath, resolve);
    });
    await chmod(settings.socketPath, 0o600);
  }
  let cleanupInProgress: Promise<void> | undefined;
  const cleanAccounts = () => {
    if (!accountStore || cleanupInProgress) return;
    cleanupInProgress = Promise.allSettled([accountStore.cleanup(), accountStore.cleanupSignInFlows()])
      .then((results) => {
        if (results.some(({ status }) => status === "rejected")) throw new Error("gateway_account_cleanup_failed");
      })
      .catch(() => logEvent({ event: "model_gateway.account_store_failed", code: "cleanup_failed" }))
      .finally(() => { cleanupInProgress = undefined; });
  };
  const cleanupTimer = accountStore && setInterval(cleanAccounts, 60_000).unref();
  cleanAccounts();
  logEvent({ event: "model_gateway.ready" });
  const stop = () => {
    clearInterval(cleanupTimer);
    server.close(() => void Promise.resolve(cleanupInProgress).finally(close));
    server.closeAllConnections();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
void main().catch(() => {
  logEvent({ event: "model_gateway.start_failed" });
  process.exitCode = 1;
});
