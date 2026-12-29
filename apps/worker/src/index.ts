import { rmSync, writeFileSync } from "node:fs";
import { createHttpUserComputerGateway } from "./user-computer-gateway.ts";
import { pathToFileURL } from "node:url";
import { openArtifactStore, PROVIDER_SESSIONS, createMessagingSurface, createComposioClient, createBackgroundJobPool, createMemoryEmbedder, createPostgresReconciliationLeadership, createSecretStore, GraphileJobPublisher, GraphileJobWorkerHost } from "@ownbot/adapters";
import { createDb, databaseUrl, deferBackgroundJob, isCurrentBackgroundJob, readHostDrain } from "@ownbot/db";
import { env } from "@ownbot/runner/env.ts";
import type { AgentRuntime } from "@ownbot/runner/executor/agent-runtime.ts";
import { createProviderShortCall } from "@ownbot/runner/executor/provider-short-call.ts";
import { createRemoteAgUiRuntime } from "@ownbot/runner/executor/remote-runtime.ts";
import { createRemoteCredentialLoader } from "@ownbot/runner/executor/remote-credential.ts";
import { createProviderRuntimes } from "@ownbot/runner/executor/cli-runtime.ts";
import { createHostOwnerCheck, hostOwnerSettings } from "@ownbot/runner/executor/host-owner.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import { createJobReconciler } from "@ownbot/runner/services/background-jobs.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { createScheduleService } from "@ownbot/runner/services/schedules.ts";
import { sandboxLifecycle } from "@ownbot/runner/sandbox/from-env.ts";
import { createDbSecretRecords } from "@ownbot/runner/services/secrets.ts";
import { createToolSources } from "@ownbot/runner/tools/governed.ts";
import { createMcpMemberCredentialStore } from "@ownbot/runner/services/mcp-member-credentials.ts";
import { createWebsiteLoginStore } from "@ownbot/runner/services/website-logins.ts";

import { createMessagingDeliveryService } from "@ownbot/runner/services/messaging-delivery.ts";
import { createWorkerLifecycle, readAuditRetentionDays, readEventDeltaRetentionDays, readRoutineDigestUtcHour } from "./lifecycle.ts";
import type { GuardedFetch } from "@ownbot/adapters";
import { createMobilePushJobs } from "./mobile-push.ts";

import manifest from "../package.json" with { type: "json" };
import { startServicePresence } from "@ownbot/runner/services/service-presence.ts";
import { readMetricsPort, startMetricsServer } from "@ownbot/runner/metrics/metrics-server.ts";

export async function startWorker(runtime?: AgentRuntime, sessions = PROVIDER_SESSIONS, makeSandbox = sandboxLifecycle, vaultFetch?: GuardedFetch): Promise<void> {
  const auditRetentionDays = readAuditRetentionDays(process.env.AUDIT_RETENTION_DAYS);
  const eventDeltaRetentionDays = readEventDeltaRetentionDays(process.env.EVENT_DELTA_RETENTION_DAYS);
  const routineDigestUtcHour = readRoutineDigestUtcHour(process.env.ROUTINE_DIGEST_UTC_HOUR);
  const metricsPort = readMetricsPort(process.env.METRICS_PORT);
  const handle = createDb();
  const secrets = createSecretStore({ records: createDbSecretRecords(handle.db), encryptionKey: env.secretsKey });
  const remoteCredential = createRemoteCredentialLoader(handle.db, secrets);
  try { await secrets.start(); } catch (error) { await handle.close(); throw error; }
  const report = (entry?: { event: "queue.message" | "queue.failed"; level: string }) => {
    if (!entry) logEvent({ event: "queue.reconcile_failed" });
    else if (entry.event === "queue.failed") logEvent({ event: "queue.failed", level: entry.level });
    else logEvent({ event: "queue.message", level: entry.level });
  };
  const pool = createBackgroundJobPool({ connectionString: databaseUrl(), maxConnections: 4, report });
  const publisher = new GraphileJobPublisher(pool, report);
  const reconciler = createJobReconciler({ db: handle.db, publisher, leadership: createPostgresReconciliationLeadership(pool), listen: handle.listen });
  const runs = new RunRegistry({ db: handle.db });
  // Off (undefined) unless SANDBOX_PROVIDER is set: then no sandbox tool and no supervisor call.
  const sandbox = makeSandbox(handle.db, env.sandbox);
  const store = await openArtifactStore(env.artifacts);
  if (!store) logEvent({ event: "artifact.storage_unavailable" });
  const attachmentStorage = { store, sandbox, maxBytes: env.artifacts.artifactMaxBytes, memberMaxBytes: env.artifacts.memberFileMaxBytes };
  let failed = false;
  const workerId = crypto.randomUUID();
  const host = new GraphileJobWorkerHost(pool, {
    isCurrent: (receipt) => isCurrentBackgroundJob(handle.db, receipt), report,
    drain: {
      isActive: async () => Boolean(await readHostDrain(handle.db)),
      defer: (receipt) => deferBackgroundJob(handle.db, receipt),
    },
    concurrency: env.routines.maxConcurrent,
    onFatal: () => { failed = true; void shutdown(); },
  });
  const messaging = createMessagingDeliveryService({ db: handle.db, secrets, surface: createMessagingSurface(env.messaging), publicUrl: env.publicUrl });
  const cli = { db: handle.db, cliSandbox: sandbox, cliOwner: createHostOwnerCheck(handle.db, hostOwnerSettings()) };
  const memoryEmbedder = env.memoryEmbeddings ? createMemoryEmbedder(env.memoryEmbeddings) : undefined;
  const pushJobs = createMobilePushJobs(handle.db);
  const worker = createRunWorker({
    ...cli,
    attachmentStorage,
    runtime,
    messagingDeliver: messaging.deliver,
    ...(env.secretsKey ? {
      userComputers: createHttpUserComputerGateway(
        process.env.OWNBOT_COMPUTER_API_URL?.trim() || `http://127.0.0.1:${env.port}`, env.secretsKey,
      ),
    } : {}),
    abortMessagingForActor: messaging.abortActor,
    memoryEmbedder,
    host: {
      start: (handlers) => host.start({ ...handlers, ...pushJobs }),
      stop: () => host.stop(),
      get completion() { return host.completion; },
    },
    runs, listen: handle.listen,
    shortCall: createProviderShortCall(cli, sessions),
    eventPipeline: { ...env.eventPipeline, checkpointMs: Math.min(25, env.eventPipeline.checkpointMs || 25) },
    remoteSecrets: secrets,
    remoteRuntime: (bot) => createRemoteAgUiRuntime({ bot, settings: env.remoteAgents, credential: remoteCredential }),
    cliRuntime: createProviderRuntimes(sessions),
    ...createToolSources({
      db: handle.db, secrets, mcp: env.mcp, sandbox,
      attachments: attachmentStorage,
      websiteLogins: createWebsiteLoginStore(handle.db, env.secretsKey),
      secretsKey: env.secretsKey,
      vaultFetch,
      loadMemberCredential: createMcpMemberCredentialStore(handle.db, env.secretsKey).load,
      schedules: createScheduleService(handle.db),
      memoryEmbedder,
      composio: env.composio ? { settings: env.composio, client: createComposioClient(env.composio) } : undefined,
    }),
  });
  const lifecycle = createWorkerLifecycle({
    db: handle.db, listen: handle.listen, workerId, worker, outbox: reconciler, messaging, sandbox,
    refreshDrain: () => host.refreshDrain(),
    auditRetentionDays, eventDeltaRetentionDays, routineDigestUtcHour, artifactStore: store, report,
  });
  let presence: Awaited<ReturnType<typeof startServicePresence>> | undefined;
  let closeMetrics: ReturnType<typeof startMetricsServer>;
  let stopping: Promise<void> | undefined;
  const readyFile = process.env.OWNBOT_WORKER_READY_FILE;
  function shutdown(drain = false): Promise<void> {
    return stopping ??= (async () => {
      if (readyFile) rmSync(readyFile, { force: true });
      await lifecycle.stop(drain);
      await closeMetrics?.();
      await presence?.stop();
      await publisher.close();
      await pool.end();
      await handle.close();
      process.exitCode = failed ? 1 : 0;
    })();
  }
  try {
    presence = await startServicePresence(handle.db, {
      id: workerId, role: "worker", version: process.env.OWNBOT_VERSION?.trim() || manifest.version,
    });
    process.on("SIGINT", () => { void shutdown(); });
    process.on("SIGTERM", () => { void shutdown(); });
    process.on("SIGUSR2", () => { void shutdown(true); });
    closeMetrics = startMetricsServer("worker", metricsPort, worker.renderAdmissionMetrics);
    await lifecycle.start();
    if (readyFile && !stopping) writeFileSync(readyFile, workerId, { mode: 0o600 });
  } catch (error) { failed = true; await shutdown(); throw error; }
  if (stopping) return;
  logEvent({ event: "worker.ready" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void startWorker().catch(() => { logEvent({ event: "queue.reconcile_failed" }); process.exitCode = 1; });
}
