import { GatewaySignInAnswerSchema, GatewaySignInFlowSchema, gatewaySignInAnswerContext, type GatewaySignInFlow, PersonalProviderFlowSchema, WorkspaceProvidersSchema, ProviderModelsSchema, ProviderSettingSchema, ProviderSettingsSchema, ProviderUpdatePreferenceSchema, ProviderNativeToolPreferenceSchema, type ProviderNativeToolMode, type PersonalProviderAnswer, type ProviderCommand, type ProviderId } from "@ownbot/contracts";
import { ApiError, apiJson, apiNoContent } from "./client";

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

const gatewayPath = (provider: ProviderId) => `${personalPath(provider)}/gateway`;

async function gatewayFlow(path: string, options: RequestInit = {}) {
  return GatewaySignInFlowSchema.parse(await apiJson<unknown>(path, { method: "POST", cache: "no-store", ...options }));
}

export const startGatewaySignIn = (provider: ProviderId) => gatewayFlow(`${gatewayPath(provider)}/login`);

export async function pollGatewaySignIn(provider: ProviderId, flow: GatewaySignInFlow, signal: AbortSignal) {
  try {
    return await gatewayFlow(`${gatewayPath(provider)}/login/${flow.id}/poll`, { signal });
  } catch (error) {
    const retryAfterMs = Math.max(1000, Math.min(flow.pollAfterMs ?? 1000, 5000));
    const unavailable = error instanceof TypeError ||
      (error instanceof ApiError && [502, 503, 504].includes(error.status));
    if (unavailable && !signal.aborted && Date.now() + retryAfterMs < flow.expiresAt) {
      return { ...flow, pollAfterMs: retryAfterMs };
    }
    throw error;
  }
}

export async function answerGatewaySignIn(provider: ProviderId, flow: GatewaySignInFlow, token: string) {
  if (!flow.challenge || flow.challenge.kind === "device" || !flow.nonce) throw new Error("Credential challenge is missing");
  const decode = (value: string) => Uint8Array.from(atob(value), (byte) => byte.charCodeAt(0));
  const encode = (value: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(value)));
  const publicKey = await crypto.subtle.importKey("spki", decode(flow.challenge.publicKey),
    { name: "RSA-OAEP", hash: "SHA-256" }, false, ["wrapKey"]);
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(token);
  try {
    const ciphertext = await crypto.subtle.encrypt({
      name: "AES-GCM", iv, additionalData: gatewaySignInAnswerContext(flow.id, flow.nonce),
    }, key, plaintext);
    const wrappedKey = await crypto.subtle.wrapKey("raw", key, publicKey, "RSA-OAEP");
    const answer = GatewaySignInAnswerSchema.parse({
      nonce: flow.nonce, iv: encode(iv.buffer), wrappedKey: encode(wrappedKey), ciphertext: encode(ciphertext),
    });
    return gatewayFlow(`${gatewayPath(provider)}/login/${flow.id}/answer`, {
      headers: { "content-type": "application/json" }, body: JSON.stringify(answer),
    });
  } finally {
    plaintext.fill(0);
  }
}

export const cancelGatewaySignIn = (provider: ProviderId, flowId: string) =>
  apiNoContent(`${gatewayPath(provider)}/login/${flowId}/cancel`, { method: "POST", cache: "no-store" });

export const disconnectGatewaySignIn = (provider: ProviderId) =>
  apiNoContent(`${gatewayPath(provider)}/disconnect`, { method: "POST", cache: "no-store" });
