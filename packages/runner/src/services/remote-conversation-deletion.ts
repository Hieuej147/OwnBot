import type { SecretStore } from "@ownbot/adapter-kit";
import { GuardedHttpError, guardedRequest } from "@ownbot/adapters";
import { REMOTE_DELETE_MAX_ATTEMPTS, backgroundJobKey, type BackgroundJob, type JobReceipt } from "@ownbot/contracts";
import { isCurrentBackgroundJob, lockCurrentBackgroundJob, retireBackgroundJob, stageBackgroundJob, type Db } from "@ownbot/db";
import { checkRemoteEndpoint, env, type RemoteAgentSettings } from "../env.ts";
import { DialRefusedError } from "../executor/agent-runtime.ts";
import { remoteDial, remoteThreadId } from "../executor/remote-runtime.ts";
import { createActionGateway, createDbAuditStore, createDbPolicySource } from "../gateway/gateway.ts";
import { toolPolicyMode } from "../gateway/mode.ts";

type DeleteJob = Extract<BackgroundJob, { name: "remote.delete" }>;

export async function deleteRemoteConversation(deps: {
  db: Db;
  remoteAgents?: RemoteAgentSettings;
  remoteSecrets?: Pick<SecretStore, "load">;
}, payload: DeleteJob["payload"], receipt: JobReceipt): Promise<void> {
  const { db } = deps;
  if (receipt.userId !== payload.userId || receipt.key !== backgroundJobKey({ name: "remote.delete", payload }) ||
    !await isCurrentBackgroundJob(db, receipt)) return;
  const settings = deps.remoteAgents ?? env.remoteAgents;
  const verdict = checkRemoteEndpoint(settings, payload.endpointUrl);
  const retry = verdict?.ok ? await sendDelete(deps, settings, payload, receipt, new URL(verdict.url)) : false;
  if (!retry || payload.attempt >= REMOTE_DELETE_MAX_ATTEMPTS) {
    await retireBackgroundJob(db, receipt);
    return;
  }
  await db.transaction(async (tx) => {
    if (!await lockCurrentBackgroundJob(tx, receipt)) return;
    await stageBackgroundJob(tx, {
      job: { name: "remote.delete", payload: { ...payload, attempt: payload.attempt + 1 } },
      availableAt: new Date(Date.now() + 2 ** (payload.attempt - 1) * 10_000),
      maxAttempts: REMOTE_DELETE_MAX_ATTEMPTS,
    });
  });
}

async function sendDelete(deps: { db: Db; remoteSecrets?: Pick<SecretStore, "load"> }, settings: RemoteAgentSettings,
  payload: DeleteJob["payload"], receipt: JobReceipt, url: URL): Promise<boolean> {
  const origin = url.origin;
  let credential = settings.credentials.get(origin);
  if (payload.credential) {
    const { userId, secretId, header } = payload.credential;
    try {
      const value = await deps.remoteSecrets?.load({ userId, id: secretId });
      if (!value) return false;
      credential = { header, value };
    } catch {
      return false;
    }
  }
  url.pathname = url.pathname.replace(/\/+$/u, "") + "/threads/" + remoteThreadId(payload.botId, payload.threadId);
  url.search = "";
  const gateway = createActionGateway({ mode: toolPolicyMode(), audit: createDbAuditStore(deps.db), policies: createDbPolicySource(deps.db) });
  const dial = remoteDial(gateway, { userId: payload.userId, botId: payload.botId, threadId: null, runId: null, initiator: "person" },
    () => isCurrentBackgroundJob(deps.db, receipt));
  const controller = new AbortController();
  const timeoutMs = Math.min(settings.connectTimeoutMs, 5_000);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const status = await dial.govern(url.host, async (permit) => {
      dial.redeem(permit);
      const response = await guardedRequest({
        url: url.href, method: "DELETE", signal: controller.signal,
        headers: { "user-agent": "OwnBot", ...(credential ? { [credential.header]: credential.value } : {}) },
        allowPrivate: settings.privateOrigins.has(origin), connectTimeoutMs: timeoutMs, idleTimeoutMs: timeoutMs, maxBodyBytes: 1024,
      });
      return response.status;
    });
    // The conversation still runs, or the agent is restarting or at capacity.
    return status === 409 || status >= 500;
  } catch (error) {
    if (error instanceof DialRefusedError) return false;
    if (error instanceof GuardedHttpError) {
      return ["dns_failed", "connect_failed", "connect_timeout", "disconnected", "idle_timeout", "aborted"].includes(error.failure);
    }
    if (controller.signal.aborted) return true;
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
