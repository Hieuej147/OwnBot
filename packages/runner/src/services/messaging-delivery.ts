import type { MessagingSurface, SecretStore } from "@ownbot/adapter-kit";
import { MessagingCredentialSchema, type JobReceipt } from "@ownbot/contracts";
import { authorizeMessagingSend, claimMessagingDelivery, finishMessagingDelivery, listMessagingOutcomes, queueMessagingOutcome, readMessagingReply, type Db } from "@ownbot/db";

export function createMessagingDeliveryService(input: { db: Db; secrets: SecretStore; surface: MessagingSurface; publicUrl?: string }) {
  const controllers = new Map<AbortController, string>();
  let stopping = false;
  return {
    async reconcile() {
      if (stopping) return;
      for (const { origin, run } of await listMessagingOutcomes(input.db)) {
        let text = run.status === "completed" ? await readMessagingReply(input.db, origin) : run.status === "cancelled" ? "The run was cancelled." : run.status === "failed" ? "The run failed. Open OwnBot for details." : "The run needs your approval in OwnBot.";
        if (!text && !run.taskId) text = "The run completed without a text response.";
        await queueMessagingOutcome(input.db, { scope: origin, inboundId: origin.inboundId, outcome: run.status, text });
      }
    },
    async deliver(scope: { userId: string; deliveryId: string }, receipt: JobReceipt) {
      if (stopping) return;
      const claim = await claimMessagingDelivery(input.db, { ...scope, receipt });
      if (!claim) return;
      const controller = new AbortController(); controllers.set(controller, scope.userId);
      const timer = setTimeout(() => controller.abort(), 15_000);
      let sending = false;
      try {
        const credential = MessagingCredentialSchema.parse(JSON.parse(await input.secrets.load({ userId: scope.userId, id: claim.integration.secretId! })));
        const authorized = !stopping && !controller.signal.aborted && await authorizeMessagingSend(input.db, { ...scope, token: claim.token });
        if (!authorized) { await finishMessagingDelivery(input.db, { ...scope, token: claim.token, status: "cancelled" }); return; }
        const { provider, workspaceId, channelId, senderId, messageId, conversationId, serviceUrl } = claim.source;
        let text = claim.row.text;
        if (input.publicUrl) { const url = new URL(input.publicUrl); url.searchParams.set("bot", claim.integration.botId); url.searchParams.set("thread", claim.row.threadId); text += `\n\n${url.href}`; }
        sending = true;
        const result = await input.surface.sendToThread({ provider, credential, destination: { provider, workspaceId, channelId, senderId, messageId, conversationId, ...(serviceUrl ? { serviceUrl } : {}) }, text, clientMessageId: claim.row.id, signal: controller.signal, authorize: () => !stopping && !controller.signal.aborted ? authorizeMessagingSend(input.db, { ...scope, token: claim.token }) : Promise.resolve(false) });
        await finishMessagingDelivery(input.db, { ...scope, token: claim.token, ...result });
      } catch {
        // Once the send begins an ambiguous result is never replayed.
        const status = sending ? "uncertain" : await authorizeMessagingSend(input.db, { ...scope, token: claim.token }) ? "failed" : "cancelled";
        await finishMessagingDelivery(input.db, { ...scope, token: claim.token, status });
      } finally { clearTimeout(timer); controllers.delete(controller); }
    },
    abortActor(userId: string) {
      for (const [controller, actorId] of controllers) if (actorId === userId) controller.abort();
    },
    stop() { stopping = true; for (const controller of controllers.keys()) controller.abort(); },
  };
}
