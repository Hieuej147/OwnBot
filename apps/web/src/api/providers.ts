import { PersonalProviderFlowSchema, WorkspaceProvidersSchema, ProviderModelsSchema, ProviderSettingSchema, ProviderSettingsSchema, ProviderUpdatePreferenceSchema, ProviderNativeToolPreferenceSchema, type ProviderNativeToolMode, type PersonalProviderAnswer, type ProviderCommand, type ProviderId } from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

export async function listWorkspaceProviders(signal?: AbortSignal) {
  return WorkspaceProvidersSchema.parse(await apiJson<unknown>("/api/me/providers", { signal })).providers;
}

export async function listProviderSettings(signal?: AbortSignal) {
  return ProviderSettingsSchema.parse(await apiJson<unknown>("/api/provider-settings", { signal }));
}

export async function listProviderModels(id: ProviderId, signal?: AbortSignal, personal = false) {
  return ProviderModelsSchema.parse(await apiJson<unknown>(`/api/${personal ? "me/providers" : "provider-settings"}/${id}/models`, { signal, ...(personal ? { cache: "no-store" as const } : {}) }));
}

export async function updateProviderSetting(id: ProviderId, command: ProviderCommand) {
  return ProviderSettingSchema.parse(await apiJson<unknown>(`/api/provider-settings/${id}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command),
  }));
}

export async function updateProviderPreference(checkForCliUpdates: boolean) {
  return ProviderUpdatePreferenceSchema.parse(await apiJson<unknown>("/api/provider-settings/preferences", {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ checkForCliUpdates }),
  }));
}

export async function updateProviderNativeTools(id: ProviderId, nativeTools: ProviderNativeToolMode) {
  return ProviderNativeToolPreferenceSchema.parse(await apiJson<unknown>(`/api/provider-settings/${id}/native-tools`, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ nativeTools }),
  }));
}

const personalPath = (provider: ProviderId) => `/api/me/providers/${provider}`;

export async function startPersonalProvider(provider: ProviderId) {
  return PersonalProviderFlowSchema.parse(await apiJson<unknown>(`${personalPath(provider)}/login`, { method: "POST", cache: "no-store" }));
}

export async function pollPersonalProvider(provider: ProviderId, flow: string, signal: AbortSignal) {
  return PersonalProviderFlowSchema.parse(await apiJson<unknown>(`${personalPath(provider)}/login/${flow}`, { signal, cache: "no-store" }));
}

export async function answerPersonalProvider(provider: ProviderId, flow: string, answer: PersonalProviderAnswer) {
  return PersonalProviderFlowSchema.parse(await apiJson<unknown>(`${personalPath(provider)}/login/${flow}/answer`, {
    method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(answer),
  }));
}

export const cancelPersonalProvider = (provider: ProviderId, flow: string) =>
  apiNoContent(`${personalPath(provider)}/login/${flow}/cancel`, { method: "POST", cache: "no-store" });

export const disconnectPersonalProvider = (provider: ProviderId) =>
  apiNoContent(`${personalPath(provider)}/disconnect`, { method: "POST", cache: "no-store" });
