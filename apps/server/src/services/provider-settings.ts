import {
  claimHostProviderAccountWriter, listProviderAccounts, listProviderNativeToolModes, lockProviderAccount, releaseProviderAccountWriter, setProviderNativeToolMode, updateProviderAccount,
  type Db,
} from "@ownbot/db";
import {
  ModelGatewayProviderSchema, OwnerGatewayProviderSchema, OwnerSubscriptionProviderSchema, PersonalGatewayProviderSchema,
  PROVIDER_NAMES,
  ProviderIdSchema,
  ProviderModelsSchema,
  ProviderSettingSchema,
  ProviderSettingsSchema,
  ProviderUpdatePreferenceSchema,
  type GatewaySignInStatusResult,
  type OwnerGatewayProvider,
  type ProviderCommand,
  type ProviderId,
  type ProviderNativeToolMode,
  type ProviderSetting,
} from "@ownbot/contracts";

import { listModelGatewayCatalog, modelGatewayEnabled } from "@ownbot/runner/executor/model-gateway.ts";

export function providerNativeToolPreferences(db: Db) {
  return {
    list: () => listProviderNativeToolModes(db),
    save: (id: ProviderId, mode: ProviderNativeToolMode) => setProviderNativeToolMode(db, id, mode),
  };
}

export class ProviderSettingsError extends Error {
  constructor(readonly code: "provider_unavailable" | "provider_conflict" | "not_found") {
    super(code);
  }
}

export function createProviderSettings(
  options?: {
    url: string; token: string; fetch?: typeof globalThis.fetch;
    account?: { db: Db; ownerId: () => Promise<string | undefined> };
  },
  // With the model gateway, owner credential edits hold the gateway's refresh lease so only one writer changes the home.
  credentialLease?: <T>(provider: OwnerGatewayProvider, edit: () => Promise<T>) => Promise<T>,
  kubernetesSignIn?: () => never,
) {
  const conflict = () => new ProviderSettingsError("provider_conflict");
  const unavailable = () => new ProviderSettingsError("provider_unavailable");
  const authCommands = new Set<ProviderCommand["action"]>(["connect", "answer", "disconnect", "key"]);

  async function ownerCommand(id: ProviderId, command: ProviderCommand, change: () => Promise<ProviderSetting>) {
    const access = options?.account;
    const userId = authCommands.has(command.action) && await access?.ownerId();
    if (!access || !userId) return change();
    const scope = { userId, provider: id };
    const outcome = await access.db.transaction(async (tx) => {
      const account = (await lockProviderAccount(tx, scope, true))!;
      const active = account.writerExpiresAt && account.writerExpiresAt.getTime() > Date.now();
      const continuation = account.state === "connecting" && (command.action === "answer" || command.action === "disconnect");
      if (active && !continuation) throw conflict();
      const reserved = account.writer && continuation ? account.writer : crypto.randomUUID();
      const until = account.writerExpiresAt && continuation
        ? account.writerExpiresAt : new Date(Date.now() + (command.action === "connect" ? 12 * 60_000 : 120_000));
      const result = await change().then((value) => ({ value }), (error: unknown) => ({ error }));
      if ("error" in result) {
        // A timed out supervisor may still be writing to the home.
        if (!(result.error instanceof ProviderSettingsError) || result.error.code === "provider_unavailable") {
          await updateProviderAccount(tx, account, { writer: reserved, writerExpiresAt: until });
        }
        return result;
      }
      const connecting = result.value.status === "connecting";
      await updateProviderAccount(tx, account, {
        state: connecting ? "connecting" : "signed_out", writer: connecting ? reserved : null, writerExpiresAt: connecting ? until : null,
      });
      return result;
    });
    if ("error" in outcome) throw outcome.error;
    return outcome.value;
  }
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
    ownerCredentialManaged: (id: keyof typeof PROVIDER_NAMES) => modelGatewayEnabled() && ModelGatewayProviderSchema.safeParse(id).success,
    async configureUpdates(preference: { checkForCliUpdates: boolean }) {
      const result = ProviderUpdatePreferenceSchema.safeParse(await request("/providers/preferences", preference));
      if (!result.success) throw new ProviderSettingsError("provider_unavailable");
      return result.data;
    },
    async list(gatewayStatus: GatewaySignInStatusResult = {}) {
      function withGatewaySignIn(setting: ProviderSetting): ProviderSetting {
        const provider = PersonalGatewayProviderSchema.safeParse(setting.id);
        const gatewaySignIn = provider.success ? gatewayStatus[provider.data] : undefined;
        return gatewaySignIn ? { ...setting, gatewaySignIn } : kubernetesSignIn
          ? { ...setting, signInUnavailableReason: "kubernetes_cli_signin_unavailable" }
          : setting;
      }
      if (!options) return { providers: ProviderIdSchema.options.map((id) => withGatewaySignIn({
        id, version: null, status: "unavailable", versions: [], acceptsKey: false,
      })) };
      const access = options.account;
      const id = await access?.ownerId();
      const before = access && id ? await listProviderAccounts(access.db, id) : [];
      const result = ProviderSettingsSchema.safeParse(await request("/providers"));
      if (!result.success) throw unavailable();
      if (access) await Promise.all(before.filter((account) => account.state === "connecting").map(async (account) => {
        const setting = result.data.providers.find((provider) => provider.id === account.provider);
        if (setting?.status !== "signed_out" && setting?.status !== "ready") return;
        await access.db.transaction(async (tx) => {
          const current = await lockProviderAccount(tx, account);
          if (!current || current.revision !== account.revision || current.writer !== account.writer) return;
          await updateProviderAccount(tx, current, { state: "signed_out", writer: null, writerExpiresAt: null });
        });
      }));
      return { ...result.data, providers: result.data.providers.map(withGatewaySignIn) };
    },
    async models(id: keyof typeof PROVIDER_NAMES) {
      const provider = OwnerSubscriptionProviderSchema.safeParse(id);
      if (modelGatewayEnabled() && id === "claude") {
        const result = ProviderModelsSchema.safeParse(await request("/providers/claude/offline/models"));
        if (!result.success) throw unavailable();
        return result.data;
      }
      if (modelGatewayEnabled() && provider.success) {
        const models = await listModelGatewayCatalog(provider.data).catch(() => undefined);
        if (!models) throw unavailable();
        return models;
      }
      const access = options?.account;
      const userId = await access?.ownerId();
      const scope = userId ? { userId, provider: id } : undefined;
      const claim = access && scope ? await claimHostProviderAccountWriter(access.db, scope, new Date(Date.now() + 180_000)) : undefined;
      if (scope && !claim) throw conflict();
      const release = async () => {
        if (access && scope && claim) await releaseProviderAccountWriter(access.db, scope, claim.writer);
      };
      const raw = await request(`/providers/${id}/models`).catch(async (error: unknown) => {
        if (error instanceof ProviderSettingsError && error.code !== "provider_unavailable") await release();
        throw error;
      });
      const result = ProviderModelsSchema.safeParse(raw);
      if (!result.success) throw unavailable();
      await release();
      return result.data;
    },
    async command(id: keyof typeof PROVIDER_NAMES, command: ProviderCommand) {
      if (authCommands.has(command.action)) kubernetesSignIn?.();
      return ownerCommand(id, command, async () => {
        const provider = OwnerGatewayProviderSchema.safeParse(id);
        const apply = () => request(`/providers/${id}`, command);
        const response = credentialLease && authCommands.has(command.action) && modelGatewayEnabled() && provider.success
          ? await credentialLease(provider.data, apply) : await apply();
        const result = ProviderSettingSchema.safeParse(response);
        if (!result.success || result.data.id !== id) throw unavailable();
        return result.data;
      });
    },
  };
}

export type ProviderSettingsService = ReturnType<typeof createProviderSettings>;
