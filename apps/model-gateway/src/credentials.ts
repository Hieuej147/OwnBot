import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm, writeFile } from "node:fs/promises";
import { machine, release, type as osType } from "node:os";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { GatewayApiKeyProviderSchema, OwnerSubscriptionProviderSchema, parseNamedAgentKey, piGatewayBackend, supportsSharedProvider, type OwnerGatewayProvider, type ModelGatewayProvider, type ModelGatewayMode, type PersonalGatewayProvider, type PiGatewayBackend } from "@ownbot/contracts";

import type { createAccountStore } from "./account-store.ts";

type OAuthFields = Record<string, unknown>;
type Snapshot = { revision: string; fingerprint: string };
export type Credential = {
  mode: ModelGatewayMode; piBackend?: PiGatewayBackend; revision: string; access: string; accountId?: string; deviceId?: string; refresh?: string; expiry?: number;
  path: string; fingerprint: string; document?: OAuthFields;
};
type OAuthProvider = keyof typeof OAUTH;
type RelayCredential = Pick<Credential, "access" | "accountId" | "deviceId" | "refresh" | "expiry">;
type OAuthCredential = RelayCredential & { refresh: string; expiry: number; document: OAuthFields };
type RefreshLease = <T>(provider: OwnerGatewayProvider, refresh: () => Promise<T>) => Promise<T>;
const REFRESH_SKEW_MS = 120_000;
const MAX_FILE = 64 * 1024;
export const codexOAuth = { file: "auth.json", endpoint: "https://auth.openai.com/oauth/token", clientId: "app_EMoamEEZ73f0CkXaXp7hrann" };
export const kimiOAuth = {
  file: ".kimi/credentials/kimi-code.json",
  endpoint: "https://auth.kimi.com/api/oauth/token",
  deviceEndpoint: "https://auth.kimi.com/api/oauth/device_authorization",
  clientId: "17e5f671-d194-4dfb-9706-5516cb48c098",
  version: "1.52.0",
};

export function kimiOAuthHeaders(deviceId: string) {
  return new Headers({
    "content-type": "application/x-www-form-urlencoded", accept: "application/json",
    "x-msh-platform": "kimi_cli", "x-msh-version": kimiOAuth.version,
    "x-msh-device-name": "OwnBot", "x-msh-device-model": `${osType()} ${machine()}`,
    "x-msh-os-version": release().replace(/[^\x20-\x7e]/g, "") || "unknown",
    "x-msh-device-id": deviceId,
  });
}

const OAUTH = {
  claude: { file: ".credentials.json", endpoint: "https://platform.claude.com/v1/oauth/token", clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e" },
  codex: codexOAuth,
  kimi: kimiOAuth,
};
const SUBSCRIPTION_FILE = { claude: OAUTH.claude.file, codex: OAUTH.codex.file, kimi: OAUTH.kimi.file, mistral: ".vibe/.env" };

function field(value: unknown) {
  return typeof value === "string" && value.length <= 16_384 && /^[\x21-\x7e]+$/.test(value) ? value : undefined;
}

export { field as credentialField };

export function jwtExpiry(token: string) {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    if (Number.isFinite(exp) && exp > 0) return exp * 1000 as number;
  } catch { return; }
}

async function secureRead(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_FILE) throw new Error("Invalid credential file");
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size) throw new Error("Credential changed during read");
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await file.close();
  }
}

const fingerprint = (contents: string) => createHash("sha256").update(contents).digest("base64url");

function parseOAuth(provider: OAuthProvider, contents: string): OAuthCredential | undefined {
  try {
    const document = JSON.parse(contents) as OAuthFields;
    const oauth = (provider === "claude" ? document.claudeAiOauth : provider === "kimi" ? document : document.tokens) as OAuthFields;
    const access = field(provider === "claude" ? oauth.accessToken : oauth.access_token);
    const refresh = field(provider === "claude" ? oauth.refreshToken : oauth.refresh_token);
    const expiry = provider === "claude" ? Number(oauth.expiresAt)
      : provider === "kimi" ? Number(oauth.expires_at) * 1000
      : access && jwtExpiry(access);
    const accountId = provider === "codex" ? field(oauth.account_id) : undefined;
    if (!access || !refresh || !expiry || !Number.isFinite(expiry) || (provider === "codex" && !accountId)) return;
    const deviceId = provider === "kimi" ? field(oauth.device_id) : undefined;
    return { access, refresh, expiry, accountId, deviceId, document };
  } catch { return; }
}

async function refreshOAuth(provider: OAuthProvider, latest: OAuthCredential, fetchUpstream: typeof fetch, deviceId?: string) {
  const settings = OAUTH[provider];
  const grant = { grant_type: "refresh_token", refresh_token: latest.refresh, client_id: settings.clientId };
  if (provider === "kimi" && !deviceId) return;
  const headers = provider === "kimi" ? kimiOAuthHeaders(deviceId!)
    : new Headers({ "content-type": "application/json", accept: "application/json" });
  const response = await fetchUpstream(settings.endpoint, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers, body: provider === "kimi" ? new URLSearchParams(grant) : JSON.stringify(grant),
  });
  if (!response.ok) { await response.body?.cancel(); return; }
  const result = await response.json() as OAuthFields;
  const access = field(result.access_token);
  const refresh = field(result.refresh_token) ?? latest.refresh;
  const expiry = provider === "codex" ? access && jwtExpiry(access) : Date.now() + Number(result.expires_in) * 1000;
  if (!access || !expiry || !Number.isFinite(expiry) || expiry <= Date.now()) return;
  const document = { ...latest.document };
  if (provider === "claude") {
    document.claudeAiOauth = { ...document.claudeAiOauth as object, accessToken: access, refreshToken: refresh, expiresAt: expiry };
  } else if (provider === "kimi") {
    Object.assign(document, { access_token: access, refresh_token: refresh, expires_at: expiry / 1000, expires_in: Number(result.expires_in) });
  } else {
    document.tokens = { ...document.tokens as object, access_token: access, refresh_token: refresh,
      ...(field(result.id_token) ? { id_token: result.id_token } : {}) };
    document.last_refresh = new Date().toISOString();
  }
  return { access, refresh, expiry, document };
}

export function ownerCredentials(homes: Partial<Record<ModelGatewayProvider, string>>, lease: RefreshLease, fetchUpstream = fetch) {
  const revisions = new Map<string, Snapshot>();
  const refreshing = new Map<ModelGatewayProvider, Promise<Credential | undefined>>();
  async function load(provider: ModelGatewayProvider, mode: ModelGatewayMode): Promise<Credential | undefined> {
    if (mode === "personal_gateway") return;
    const home = homes[provider];
    if (!home || (mode === "shared" && !supportsSharedProvider(provider))) return;
    const subscription = OwnerSubscriptionProviderSchema.safeParse(provider);
    if (mode === "owner_subscription" && !subscription.success) return;
    const path = join(home, mode === "owner_subscription" && subscription.success ? SUBSCRIPTION_FILE[subscription.data] : ".ownbot-api-key");
    try {
      const contents = await secureRead(path);
      const digest = fingerprint(contents);
      const old = revisions.get(path);
      const revision = old?.fingerprint === digest ? old.revision : randomUUID();
      revisions.set(path, { fingerprint: digest, revision });
      if (mode !== "owner_subscription") {
        if (provider === "copilot") {
          // A saved GitHub token in the same settings field is only for direct sign-in.
          const named = parseNamedAgentKey(contents);
          const access = named?.name === "OPENAI_API_KEY" ? field(named.value) : undefined;
          return access ? { mode, access, revision, path, fingerprint: digest } : undefined;
        }
        const key = apiKeyCredential(provider, contents.trim());
        return key && { mode, ...key, revision, path, fingerprint: digest };
      }
      // Vibe 3.1.0 browser sign-in on headless Linux writes a long-lived API key.
      if (provider === "mistral") {
        const access = field(parseEnv(contents).MISTRAL_API_KEY);
        return access ? { mode, access, revision, path, fingerprint: digest } : undefined;
      }
      if (provider !== "claude" && provider !== "codex" && provider !== "kimi") return;
      const oauth = parseOAuth(provider, contents);
      return oauth && { ...oauth, mode, revision, path, fingerprint: digest };
    } catch { return; }
  }

  return {
    async discover(provider: ModelGatewayProvider, mode: ModelGatewayMode | "auto") {
      if (mode !== "auto") return load(provider, mode);
      return await load(provider, "owner_api_key") ?? load(provider, "owner_subscription");
    },
    async access(provider: ModelGatewayProvider, mode: ModelGatewayMode, revision: string) {
      const pending = mode === "owner_subscription" ? refreshing.get(provider) : undefined;
      if (pending) {
        await pending;
        const renewed = await load(provider, mode);
        return renewed?.revision === revision && renewed.expiry && renewed.expiry > Date.now() ? renewed : undefined;
      }
      const current = await load(provider, mode);
      if (!current || current.revision !== revision) return;
      if (!current.expiry || current.expiry > Date.now() + REFRESH_SKEW_MS) return current;
      if (provider !== "claude" && provider !== "codex" && provider !== "kimi") return;
      const started = refreshing.get(provider);
      if (started) return started.then((renewed) => renewed?.revision === revision ? renewed : undefined);
      const refresh = lease(provider, async () => {
        const latest = await load(provider, mode);
        if (!latest || latest.revision !== revision || !latest.expiry || !latest.refresh || !latest.document) return;
        if (latest.expiry > Date.now() + REFRESH_SKEW_MS) return latest;
        const deviceId = provider === "kimi" ? field((await secureRead(join(homes.kimi!, ".kimi/device_id"))).trim()) : undefined;
        const renewed = await refreshOAuth(provider, { ...latest, refresh: latest.refresh, document: latest.document, expiry: latest.expiry }, fetchUpstream, deviceId);
        if (!renewed) return;
        const contents = JSON.stringify(renewed.document);
        const temp = latest.path + "." + randomUUID();
        try {
          await writeFile(temp, contents, { mode: 0o600, flag: "wx", flush: true });
          if (fingerprint(await secureRead(latest.path)) !== latest.fingerprint) return;
          await rename(temp, latest.path);
          const directory = await open(dirname(latest.path), constants.O_RDONLY | constants.O_DIRECTORY);
          try { await directory.sync(); }
          finally { await directory.close(); }
          revisions.set(latest.path, { fingerprint: fingerprint(contents), revision });
        } finally {
          await rm(temp, { force: true });
        }
        return { ...latest, ...renewed };
      }).finally(() => refreshing.delete(provider));
      refreshing.set(provider, refresh);
      return refresh;
    },
  };
}

type PersonalAccount = { userId: string; provider: PersonalGatewayProvider };
type PersonalCredential = RelayCredential & { mode: "personal_gateway"; piBackend?: PiGatewayBackend };

export function apiKeyCredential(provider: ModelGatewayProvider, value: string): Pick<Credential, "access" | "piBackend"> | undefined {
  if (provider === "pi") {
    const named = parseNamedAgentKey(value);
    const piBackend = named && piGatewayBackend(named.name);
    const access = named && field(named.value);
    return piBackend && access ? { access, piBackend } : undefined;
  }
  const access = field(value);
  return access ? { access } : undefined;
}

export function personalKimiDeviceId(blob: Buffer) {
  return parseOAuth("kimi", blob.toString("utf8"))?.deviceId;
}

function parsePersonalOAuth(provider: PersonalGatewayProvider, contents: string) {
  if (provider !== "claude" && provider !== "codex" && provider !== "kimi") return;
  const oauth = parseOAuth(provider, contents);
  return provider !== "kimi" || oauth?.deviceId ? oauth : undefined;
}

function parsePersonalCredential(provider: PersonalGatewayProvider, blob: Buffer) {
  const contents = blob.toString("utf8");
  const oauth = parsePersonalOAuth(provider, contents);
  const key = GatewayApiKeyProviderSchema.safeParse(provider).success ||
    (provider === "claude" && !contents.trimStart().startsWith("{"))
    ? apiKeyCredential(provider, contents.trim()) : undefined;
  return { oauth, credential: oauth ?? key };
}

export function personalCredentials(store: Pick<NonNullable<ReturnType<typeof createAccountStore>>, "read" | "refresh">, fetchUpstream = fetch) {
  const pending = new Map<string, Promise<PersonalCredential | undefined>>();

  async function access(account: PersonalAccount, revision: number): Promise<PersonalCredential | undefined> {
    const stored = await store.read(account);
    if (!stored) return;
    let parsed: ReturnType<typeof parsePersonalCredential>;
    try {
      if (stored.revision !== revision) return;
      parsed = parsePersonalCredential(account.provider, stored.credential);
    } finally { stored.credential.fill(0); }
    const { oauth, credential } = parsed;
    if (!credential) return;
    if (!oauth || oauth.expiry > Date.now() + REFRESH_SKEW_MS) return { ...credential, mode: "personal_gateway" };
    const { provider } = account;
    if (provider !== "claude" && provider !== "codex" && provider !== "kimi") return;
    await store.refresh(account, stored.generation, async (blob) => {
      try {
        const current = parsePersonalOAuth(provider, blob.toString("utf8"));
        const renewed = current && await refreshOAuth(provider, current, fetchUpstream, current.deviceId);
        if (!renewed) throw new Error("gateway_account_provider_refresh_failed");
        return Buffer.from(JSON.stringify(renewed.document));
      } finally { blob.fill(0); }
    });
    // A different replica may have rotated the same revision, or a reconnect may have fenced this attempt.
    const latest = await store.read(account);
    if (!latest) return;
    try {
      if (latest.revision !== revision) return;
      const refreshed = parsePersonalOAuth(provider, latest.credential.toString("utf8"));
      if (refreshed && refreshed.expiry > Date.now()) return { ...refreshed, mode: "personal_gateway" };
    } finally { latest.credential.fill(0); }
  }

  return {
    access(account: PersonalAccount, revision: number) {
      const key = JSON.stringify([account.userId, account.provider, revision]);
      const existing = pending.get(key);
      if (existing) return existing;
      const request = access(account, revision).finally(() => pending.delete(key));
      pending.set(key, request);
      return request;
    },
  };
}
