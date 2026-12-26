import { WorkspaceProvidersSchema, ProviderModelsSchema, ProviderSettingSchema, ProviderSettingsSchema, ProviderUpdatePreferenceSchema, type ProviderCommand, type ProviderId } from "@ownbot/contracts";
import { apiJson } from "./client";

export async function listWorkspaceProviders(signal?: AbortSignal) {
  return WorkspaceProvidersSchema.parse(await apiJson<unknown>("/api/me/providers", { signal })).providers;
}

export async function listProviderSettings(signal?: AbortSignal) {
  return ProviderSettingsSchema.parse(await apiJson<unknown>("/api/provider-settings", { signal }));
}

export async function listProviderModels(id: ProviderId, signal?: AbortSignal) {
  return ProviderModelsSchema.parse(await apiJson<unknown>(`/api/provider-settings/${id}/models`, { signal }));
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
