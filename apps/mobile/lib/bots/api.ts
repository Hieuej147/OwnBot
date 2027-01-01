import { SandboxEgressResponseSchema } from "@ownbot/contracts";
import { BotIdSchema, BotResponseSchema, BotsResponseSchema, ProviderModelsSchema, ProviderSettingsSchema, WorkspaceProvidersSchema,
  RemoteAgentTestResultSchema, SecretResponseSchema, type BotOverview, type CreateBotBody, type ProviderId, type RemoteAgentTestBody,
  type UpdateBotBody } from "@ownbot/contracts";
import { workspaceBotProviderIds } from "@ownbot/client-core";
import type { HostRequest } from "../api/host";
import { hostEmpty, hostJson, jsonInit } from "../api/json";

const botPath = (id: string) => `/api/bots/${BotIdSchema.parse(id)}`;

/** Full records, for settings. The chat list keeps the shorter saved copy in lib/inbox. */
export async function listBotRecords(request: HostRequest, signal: AbortSignal): Promise<BotOverview[]> {
  return (await hostJson(request, "/api/bots", BotsResponseSchema, { signal })).bots;
}

export async function createBot(request: HostRequest, body: CreateBotBody) {
  return (await hostJson(request, "/api/bots", BotResponseSchema, jsonInit("POST", body))).bot;
}

export async function updateBot(request: HostRequest, id: string, body: UpdateBotBody) {
  return (await hostJson(request, botPath(id), BotResponseSchema, jsonInit("PATCH", body))).bot;
}

/** The server keeps the bot's history and refuses to archive the default bot. */
export function archiveBot(request: HostRequest, id: string) {
  return hostEmpty(request, botPath(id), { method: "DELETE" });
}

/**
 * The providers a workspace bot can use. An owner host without a provider service reports every provider as
 * unavailable, so it cannot say which ones work and all of them are offered.
 */
export async function listBotProviders(request: HostRequest, workspace: boolean, signal: AbortSignal): Promise<ProviderId[]> {
  if (workspace) {
    const { providers } = await hostJson(request, "/api/me/providers", WorkspaceProvidersSchema, { signal });
    return workspaceBotProviderIds(providers);
  }
  const { providers } = await hostJson(request, "/api/provider-settings", ProviderSettingsSchema, { signal });
  const known = providers.some(({ status }) => status !== "unavailable");
  return providers.filter(({ status }) => !known || status === "ready").map(({ id }) => id);
}

export async function listModels(request: HostRequest, provider: ProviderId, signal: AbortSignal, personal = false) {
  return (await hostJson(request, `/api/${personal ? "me/providers" : "provider-settings"}/${provider}/models`, ProviderModelsSchema, { signal, ...(personal ? { cache: "no-store" as const } : {}) })).models;
}

export function testRemoteAgent(request: HostRequest, body: RemoteAgentTestBody) {
  return hostJson(request, "/api/remote-agents/test", RemoteAgentTestResultSchema, jsonInit("POST", body));
}

/** Stores a remote agent's key: a new secret, or a new value for the saved one. The value is never returned. */
export async function saveAgentKey(request: HostRequest, key: { id: string } | { name: string }, value: string) {
  const { secret } = "id" in key
    ? await hostJson(request, `/api/secrets/${encodeURIComponent(key.id)}`, SecretResponseSchema, jsonInit("PUT", { value }))
    : await hostJson(request, "/api/secrets", SecretResponseSchema, jsonInit("POST", { name: key.name, value }));
  return secret.id;
}

/** Deletes a key stored for a save that did not go through. */
export function deleteAgentKey(request: HostRequest, id: string) {
  return hostEmpty(request, `/api/secrets/${encodeURIComponent(id)}`, { method: "DELETE" });
}

const networkPath = (botId: string) => `/api/bots/${encodeURIComponent(botId)}/sandbox/egress`;
export const getSandboxEgress = (request: HostRequest, botId: string, signal?: AbortSignal) =>
  hostJson(request, networkPath(botId), SandboxEgressResponseSchema, signal ? { signal } : undefined);
export const setSandboxWebAccess = (request: HostRequest, botId: string, webAccess: boolean) =>
  hostJson(request, networkPath(botId), SandboxEgressResponseSchema, jsonInit("PATCH", { webAccess }));
