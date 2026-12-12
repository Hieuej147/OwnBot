import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { MessagingSurface, SecretStore } from "@ownbot/adapter-kit";
import { MessagingCredentialSchema, type MessagingBindingBody, type MessagingCredential, type MessagingMemory, type MessagingProvider } from "@ownbot/contracts";
import { acceptMessagingInbound, allowMessagingBinding, attachBotIntegration, checkBotHookClient, deleteOwnedMessagingMemory, findMessagingIntegration, getBotForUser, listBotIntegrations, listMessagingBindings, listMessagingDeliveries, listOwnedMessagingMemories, recordBotHookFailure, revokeBotIntegration, revokeMessagingBinding, type Db } from "@ownbot/db";
import { RoutineHookError } from "./routine-hooks.ts";

export class MessagingMemoryNotFoundError extends Error {
  constructor() {
    super("Messaging binding or memory was not found");
    this.name = "MessagingMemoryNotFoundError";
  }
}

export function createMessagingService(input: { db: Db; secrets: SecretStore; surface: MessagingSurface; now?: () => Date }) {
  const owned = async (userId: string, botId: string) => {
    const bot = await getBotForUser(input.db, { userId, botId });
    if (!bot || bot.archivedAt) throw new RoutineHookError("not_found");
  };
  const fail = async (clientKey: string): Promise<never> => { await recordBotHookFailure(input.db, { clientKey, now: input.now?.() }); throw new RoutineHookError("unauthorized"); };
  return {
    async list(userId: string, botId: string) {
      await owned(userId, botId);
      return { providers: input.surface.platforms(), integrations: (await listBotIntegrations(input.db, userId, botId)).filter((row) => row.provider === "slack" || row.provider === "teams").map((row) => ({ id: row.id, provider: row.provider, enabled: row.enabled, configured: !!row.secretId, revision: row.revision })) };
    },
    async configure(userId: string, botId: string, credential: MessagingCredential, rotate: boolean) {
      await owned(userId, botId);
      if (!input.surface.platforms().includes(credential.provider)) throw new RoutineHookError("hook_not_configured");
      const old = (await listBotIntegrations(input.db, userId, botId)).find((row) => row.provider === credential.provider);
      if (rotate) {
        if (!old?.secretId) throw new RoutineHookError("hook_not_configured");
        await input.secrets.rotate({ userId, id: old.secretId, value: JSON.stringify(credential) });
      } else {
        if (old?.secretId) throw new RoutineHookError("hook_configured");
        const secret = await input.secrets.put(JSON.stringify(credential), { userId, name: `messaging-${botId}-${credential.provider}-${randomBytes(4).toString("hex")}` });
        try { if (!await attachBotIntegration(input.db, { userId, botId, provider: credential.provider, secretId: secret.id })) throw new RoutineHookError("hook_configured"); }
        catch (error) { await input.secrets.delete({ userId, id: secret.id }); throw error; }
      }
      return this.list(userId, botId);
    },
    async revoke(userId: string, botId: string, provider: MessagingProvider) {
      await owned(userId, botId);
      const secretId = await revokeBotIntegration(input.db, { userId, botId, provider });
      if (secretId) await input.secrets.delete({ userId, id: secretId });
    },
    async bindings(userId: string, botId: string) {
      await owned(userId, botId);
      return { bindings: (await listMessagingBindings(input.db, userId, botId)).map(({ binding, provider }) => ({ id: binding.id, provider, workspaceId: binding.workspaceId, channelId: binding.channelId, senderId: binding.senderId, enabled: binding.enabled, replyEnabled: binding.replyEnabled, revision: binding.revision })) };
    },
    async allow(userId: string, botId: string, body: MessagingBindingBody) {
      await owned(userId, botId);
      if (body.provider === "teams") {
        const uuid = z.string().uuid();
        if (!uuid.safeParse(body.workspaceId).success || !uuid.safeParse(body.senderId).success) throw new RoutineHookError("hook_not_configured");
        body = { ...body, workspaceId: body.workspaceId.toLowerCase(), senderId: body.senderId.toLowerCase() };
      }
      const result = await allowMessagingBinding(input.db, { ...body, userId, botId });
      if (result === "exists") throw new RoutineHookError("hook_configured");
      if (result === "not_configured") throw new RoutineHookError("hook_not_configured");
      return { binding: { ...body, id: result.id, enabled: result.enabled, revision: result.revision } };
    },
    async revokeBinding(userId: string, botId: string, id: string) {
      await owned(userId, botId);
      if (!await revokeMessagingBinding(input.db, { userId, botId, id })) throw new RoutineHookError("not_found");
    },
    async listMemories(userId: string, botId: string, bindingId: string): Promise<{ memories: MessagingMemory[] }> {
      await owned(userId, botId);
      const rows = await listOwnedMessagingMemories(input.db, { userId, botId, bindingId });
      if (!rows) throw new MessagingMemoryNotFoundError();
      return { memories: rows.map(({ id, text, createdAt }) => ({ id, text, createdAt: createdAt.toISOString() })) };
    },
    async deleteMemory(userId: string, botId: string, bindingId: string, memoryId: string) {
      await owned(userId, botId);
      if (!await deleteOwnedMessagingMemory(input.db, { userId, botId, bindingId, memoryId })) throw new MessagingMemoryNotFoundError();
    },
    async deliveries(userId: string, botId: string) {
      await owned(userId, botId);
      return { deliveries: (await listMessagingDeliveries(input.db, userId, botId)).map(({ delivery, provider }) => ({ id: delivery.id, threadId: delivery.threadId, runId: delivery.runId, provider, status: delivery.status, attempts: delivery.attempts, createdAt: delivery.createdAt.toISOString() })) };
    },
    async preflight(rawId: string, provider: MessagingProvider, address: string) {
      const clientKey = createHash("sha256").update(address).digest("hex").slice(0, 32);
      const parsed = z.string().uuid().safeParse(rawId);
      if (!parsed.success || !input.surface.platforms().includes(provider)) return fail(clientKey);
      if (await checkBotHookClient(input.db, { clientKey, now: input.now?.() }) !== "allowed") return fail(clientKey);
      const source = await findMessagingIntegration(input.db, parsed.data.toLowerCase(), provider);
      if (!source?.enabled || !source.secretId) return fail(clientKey);
      return { source, clientKey, provider };
    },
    async receive(request: { source: NonNullable<Awaited<ReturnType<typeof findMessagingIntegration>>>; clientKey: string; provider: MessagingProvider }, headers: Headers, body: Uint8Array) {
      let verified;
      try {
        const credential = MessagingCredentialSchema.parse(JSON.parse(await input.secrets.load({ userId: request.source.userId, id: request.source.secretId! })));
        verified = await input.surface.verify(request.provider, { headers, body }, credential);
      } catch { return fail(request.clientKey); }
      if (verified.kind === "challenge") return { challenge: verified.challenge };
      if (verified.kind === "ignored") return { ok: true };
      const result = await acceptMessagingInbound(input.db, { integrationId: request.source.id, userId: request.source.userId, revision: request.source.revision, message: verified.message, now: input.now?.() });
      if (result === "rate_limit") throw new RoutineHookError("rate_limit");
      return { ok: true };
    },
  };
}
export type MessagingService = ReturnType<typeof createMessagingService>;
