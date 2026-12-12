import {
  PROVIDER_NAMES,
  ProviderIdSchema,
  ProviderModelsSchema,
  ProviderSettingSchema,
  ProviderSettingsSchema,
  ProviderUpdatePreferenceSchema,
  type ProviderCommand,
  type ProviderSetting,
} from "@ownbot/contracts";

export class ProviderSettingsError extends Error {
  constructor(readonly code: "provider_unavailable" | "provider_conflict" | "not_found") {
    super(code);
  }
}

export function createProviderSettings(options?: { url: string; token: string; fetch?: typeof globalThis.fetch }) {
  async function request(path: string, command?: ProviderCommand | { checkForCliUpdates: boolean }): Promise<unknown> {
    if (!options) throw new ProviderSettingsError("provider_unavailable");
    const response = await (options.fetch ?? fetch)(new URL(path, options.url), {
      method: command && "checkForCliUpdates" in command ? "PATCH" : command ? "POST" : "GET",
      headers: { Authorization: `Bearer ${options.token}`, ...(command ? { "Content-Type": "application/json" } : {}) },
      ...(command ? { body: JSON.stringify(command) } : {}),
      signal: AbortSignal.timeout(command && "action" in command && (command.action === "install" || command.action === "update")
        ? 420_000 : path.endsWith("/models") ? 130_000 : 30_000),
      redirect: "error",
    }).catch(() => null);
    if (!response?.ok) {
      await response?.body?.cancel();
      throw new ProviderSettingsError(response?.status === 409 ? "provider_conflict" : response?.status === 404 ? "not_found" : "provider_unavailable");
    }
    return response.json().catch(() => null);
  }
  return {
    async configureUpdates(preference: { checkForCliUpdates: boolean }) {
      const result = ProviderUpdatePreferenceSchema.safeParse(await request("/providers/preferences", preference));
      if (!result.success) throw new ProviderSettingsError("provider_unavailable");
      return result.data;
    },
    async list() {
      if (!options) return { providers: ProviderIdSchema.options.map((id): ProviderSetting => ({ id, version: null, status: "unavailable", versions: [], acceptsKey: false })) };
      const result = ProviderSettingsSchema.safeParse(await request("/providers"));
      if (!result.success) throw new ProviderSettingsError("provider_unavailable");
      return result.data;
    },
    async models(id: keyof typeof PROVIDER_NAMES) {
      const result = ProviderModelsSchema.safeParse(await request(`/providers/${id}/models`));
      if (!result.success) throw new ProviderSettingsError("provider_unavailable");
      return result.data;
    },
    async command(id: keyof typeof PROVIDER_NAMES, command: ProviderCommand) {
      const result = ProviderSettingSchema.safeParse(await request(`/providers/${id}`, command));
      if (!result.success || result.data.id !== id) throw new ProviderSettingsError("provider_unavailable");
      return result.data;
    },
  };
}

export type ProviderSettingsService = ReturnType<typeof createProviderSettings>;
