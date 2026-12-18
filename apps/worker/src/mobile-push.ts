import { createGuardedFetch, type GuardedFetch } from "@ownbot/adapters";
import type { BackgroundJobHandlers } from "@ownbot/adapter-kit";
import { MOBILE_PUSH_CHANNELS, type MobilePushData } from "@ownbot/contracts";
import { claimMobilePush, mobilePushEnabled, mobilePushReceiptTargets, settleMobilePush, settleMobilePushReceipts, type Db, type MobilePushResult } from "@ownbot/db";

const EXPO_ORIGIN = "https://exp.host";

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, name)
    ? (value as Record<string, unknown>)[name] : undefined;
}

function expoResult(value: unknown, receipt: boolean): MobilePushResult {
  if (field(value, "status") === "ok") {
    const ticketId = field(value, "id");
    return !receipt && typeof ticketId === "string" && ticketId.length <= 128 && ticketId.length > 0 ? { ticketId } : "done";
  }
  const error = field(field(value, "details"), "error");
  if (field(value, "status") === "error" && error === "DeviceNotRegistered") return "invalid";
  if (field(value, "status") === "error" && !receipt && error === "MessageRateExceeded") return "retry";
  return receipt && value === undefined ? "retry" : "done";
}

export function createMobilePushJobs(db: Db, env = process.env, fetchExpo: GuardedFetch = createGuardedFetch({
  allowPrivate: false, methods: ["POST"], connectTimeoutMs: 5_000, idleTimeoutMs: 5_000, maxBodyBytes: 128 * 1024,
})): Required<Pick<BackgroundJobHandlers, "push.send" | "push.receipt">> {
  const enabled = mobilePushEnabled(env);
  const accessToken = enabled ? env.OWNBOT_EXPO_ACCESS_TOKEN?.trim() : undefined;
  async function post(endpoint: "send" | "getReceipts", body: unknown) {
    try {
      const response = await fetchExpo(`${EXPO_ORIGIN}/--/api/v2/push/${endpoint}`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(12_000),
        headers: { "content-type": "application/json", ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
        body: JSON.stringify(body),
      });
      if (response.ok) return { status: response.status, data: field(await response.json(), "data") };
      await response.body?.cancel();
      return { status: response.status };
    } catch {
      return { status: 0 };
    }
  }

  return {
    async "push.send"(scope, receipt) {
      const batch = await claimMobilePush(db, scope, receipt, enabled);
      if (!batch) return;
      const data: MobilePushData = { threadId: batch.threadId, kind: batch.kind, subjectId: batch.subjectId, unreadCount: batch.unread,
        ...(batch.kind === "task_review" ? { taskStatus: batch.failed ? "failed" : "ready_for_review" } : {}),
        ...(batch.taskId ? { taskId: batch.taskId } : {}), ...(batch.groupId ? { groupId: batch.groupId } : {}), ...(batch.groupMessageId ? { groupMessageId: batch.groupMessageId } : {}) };
      const body = batch.kind === "task_review" ? batch.failed ? "A task run failed" : "A task is ready for review" : batch.kind === "waiting" ? "A bot needs your answer" : batch.kind === "routine"
        ? batch.failed ? "A bot routine failed" : "A bot routine finished" : batch.failed ? "A bot could not finish its reply" : "A bot replied";
      const response = await post("send", batch.targets.map(({ token, tokenId, androidHeadless }) => ({
        to: token, priority: "high", ttl: 3600,
        ...(androidHeadless ? { data: { ...data, registrationId: tokenId }, contentAvailable: true }
          : { data, body, channelId: MOBILE_PUSH_CHANNELS[batch.kind], categoryId: tokenId, badge: batch.unread }),
      })));
      const tickets = Array.isArray(response.data) && response.data.length === batch.targets.length ? response.data : [];
      // Only retry a definite rejection. A lost or malformed response can follow an accepted send.
      await settleMobilePush(db, { ...scope, batchId: batch.batchId }, batch.receipt, batch.targets.map(({ id }, index) => ({
        id, result: response.status === 429 ? "retry" : expoResult(tickets[index], false),
      })));
    },
    async "push.receipt"(scope, receipt) {
      const targets = enabled ? await mobilePushReceiptTargets(db, scope) : [];
      const response = targets.length ? await post("getReceipts", { ids: targets.map(({ ticketId }) => ticketId) }) : undefined;
      await settleMobilePushReceipts(db, scope, receipt, targets.map(({ id, ticketId }) => {
        const result = expoResult(field(response?.data, ticketId), true);
        return { id, result: typeof result === "object" ? "done" : result };
      }));
    },
  };
}
