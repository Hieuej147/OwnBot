import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { SecretStore } from "@ownbot/adapter-kit";
import type { BotHookSetup, RoutineHookPayload } from "@ownbot/contracts";
import { type Db, type HookProvider, acceptBotHook, attachBotIntegration, checkBotHookClient, findBotIntegration, getBotForHookManager, listBotIntegrations, recordBotHookFailure, revokeBotIntegration } from "@ownbot/db";
import { logEvent } from "@ownbot/runner/logging/logger.ts";

export const ROUTINE_HOOK_MAX_BYTES = 64 * 1024;
const MAX_ENCODED_BYTES = Math.ceil(ROUTINE_HOOK_MAX_BYTES / 3) * 4 + 2;
export type RoutineHookErrorCode = "not_found" | "unauthorized" | "hook_configured" | "hook_not_configured" | "replay" | "rate_limit" | "body_too_large" | "length_required";
export class RoutineHookError extends Error {
  constructor(readonly code: RoutineHookErrorCode) { super(code); this.name = "RoutineHookError"; }
}

function decodePayload(body: Uint8Array): RoutineHookPayload {
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(body);
    if (!decoded.includes("\0") && Buffer.byteLength(JSON.stringify(decoded)) <= MAX_ENCODED_BYTES) return { encoding: "utf8", data: decoded };
  } catch { /* Binary data is preserved as base64. */ }
  return { encoding: "base64", data: Buffer.from(body).toString("base64") };
}

export function createBotHookService(input: { db: Db; secrets: SecretStore; now?: () => Date }) {
  const refuse = async (clientKey: string): Promise<never> => {
    await recordBotHookFailure(input.db, { clientKey, now: input.now?.() });
    throw new RoutineHookError("unauthorized");
  };
  const botOwner = async (actorId: string, botId: string) => {
    const bot = await getBotForHookManager(input.db, actorId, botId);
    if (!bot) throw new RoutineHookError("not_found");
    return bot.userId;
  };
  const integration = async (userId: string, botId: string, provider: HookProvider) =>
    (await listBotIntegrations(input.db, userId, botId)).find((row) => row.provider === provider);
  const preflight = async (rawId: string | undefined, provider: HookProvider, headers: Headers, clientAddress: string) => {
    const clientKey = createHash("sha256").update(clientAddress).digest("hex").slice(0, 32);
    const parsed = z.string().uuid().safeParse(rawId);
    if (!parsed.success) return refuse(clientKey);
    const timestamp = provider === "webhook" ? headers.get("x-ownbot-timestamp") : null;
    const signature = headers.get(provider === "webhook" ? "x-ownbot-signature" : "x-hub-signature-256");
    const deliveryId = provider === "github" ? headers.get("x-github-delivery") : null;
    if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature) || (provider === "webhook" && (!timestamp || !/^\d{10}$/.test(timestamp))) || (provider === "github" && (!deliveryId || !/^[A-Za-z0-9_-]{1,200}$/.test(deliveryId)))) return refuse(clientKey);
    const budget = await checkBotHookClient(input.db, { clientKey, timestamp: timestamp ? Number(timestamp) : undefined, now: input.now?.() });
    if (budget === "rate_limit") throw new RoutineHookError("unauthorized");
    if (budget === "invalid") return refuse(clientKey);
    const botId = parsed.data.toLowerCase();
    const source = await findBotIntegration(input.db, botId, provider);
    if (!source?.enabled || !source.secretId) return refuse(clientKey);
    return { source, timestamp, signature, deliveryId, clientKey, provider };
  };
  return {
    preflight,
    async finish(request: Awaited<ReturnType<typeof preflight>>, body: Uint8Array) {
      if (body.byteLength > ROUTINE_HOOK_MAX_BYTES) throw new RoutineHookError("body_too_large");
      let secret: string;
      try { secret = await input.secrets.load({ userId: request.source.userId, id: request.source.secretId! }); }
      catch { return refuse(request.clientKey); }
      const digest = createHmac("sha256", secret);
      if (request.provider === "webhook") digest.update(request.timestamp!).update(".");
      const expected = digest.update(body).digest();
      if (!timingSafeEqual(expected, Buffer.from(request.signature.slice(7), "hex"))) return refuse(request.clientKey);
      const result = await acceptBotHook(input.db, { userId: request.source.userId, botId: request.source.botId, provider: request.provider, integrationId: request.source.id, revision: request.source.revision, fingerprint: createHash("sha256").update(request.deliveryId ?? expected).digest("hex"), timestamp: request.timestamp ? Number(request.timestamp) : undefined, payload: decodePayload(body), bodyBytes: body.byteLength, now: input.now?.() });
      if (result.status !== "accepted") throw new RoutineHookError(result.status === "invalid" ? "unauthorized" : result.status);
      return { runId: result.runId };
    },
    async list(actorId: string, botId: string) {
      const userId = await botOwner(actorId, botId);
      return { integrations: (await listBotIntegrations(input.db, userId, botId)).filter((row) => row.provider === "webhook" || row.provider === "github").map((row) => ({ id: row.id, provider: row.provider, enabled: row.enabled, configured: row.secretId !== null, revision: row.revision })) };
    },
    async setup(actorId: string, botId: string, provider: HookProvider): Promise<BotHookSetup> {
      const userId = await botOwner(actorId, botId);
      if ((await integration(userId, botId, provider))?.secretId) throw new RoutineHookError("hook_configured");
      const secret = randomBytes(32).toString("base64url");
      const metadata = await input.secrets.put(secret, { userId, name: `bot-${botId}-${provider}-${randomBytes(4).toString("hex")}` });
      try {
        if (!await attachBotIntegration(input.db, { userId, botId, provider, secretId: metadata.id })) throw new RoutineHookError("hook_configured");
      } catch (error) {
        await input.secrets.delete({ userId, id: metadata.id }).catch(() => logEvent({ event: "queue.reconcile_failed" }));
        throw error;
      }
      return { provider, secret, secretId: metadata.id, maxBodyBytes: ROUTINE_HOOK_MAX_BYTES };
    },
    async rotate(actorId: string, botId: string, provider: HookProvider): Promise<BotHookSetup> {
      const userId = await botOwner(actorId, botId);
      const source = await integration(userId, botId, provider);
      if (!source?.secretId) throw new RoutineHookError("hook_not_configured");
      const secret = randomBytes(32).toString("base64url");
      await input.secrets.rotate({ userId, id: source.secretId, value: secret });
      return { provider, secret, secretId: source.secretId, maxBodyBytes: ROUTINE_HOOK_MAX_BYTES };
    },
    async revoke(actorId: string, botId: string, provider: HookProvider) {
      const userId = await botOwner(actorId, botId);
      const secretId = await revokeBotIntegration(input.db, { userId, botId, provider });
      if (secretId) await input.secrets.delete({ userId, id: secretId });
    },
  };
}
export type BotHookService = ReturnType<typeof createBotHookService>;
