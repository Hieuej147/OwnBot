import { randomUUID } from "node:crypto";
import { KimiDeviceVerificationUrlSchema } from "@ownbot/contracts";
import { credentialField, kimiOAuth, kimiOAuthHeaders } from "./credentials.ts";

// Kimi CLI 1.52.0, src/kimi_cli/auth/oauth.py.
export const KIMI_DEVICE_TTL_MS = 15 * 60_000;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function seconds(value: unknown, fallback: number) {
  const number = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

async function post(fetchUpstream: typeof fetch, url: string, body: Record<string, string>, deviceId: string, signal: AbortSignal) {
  const headers = kimiOAuthHeaders(deviceId);
  return fetchUpstream(url, {
    method: "POST", redirect: "error", cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    headers, body: new URLSearchParams({ client_id: kimiOAuth.clientId, ...body }),
  });
}

export async function startKimiDeviceLogin(fetchUpstream: typeof fetch, signal: AbortSignal,
  deviceId = randomUUID().replaceAll("-", ""),
) {
  const response = await post(fetchUpstream, kimiOAuth.deviceEndpoint, {}, deviceId, signal);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("kimi_device_start_failed");
  }
  const data = object(await response.json());
  const url = KimiDeviceVerificationUrlSchema.safeParse(data.verification_uri_complete);
  const code = data.user_code;
  const deviceAuthId = credentialField(data.device_code);
  if (!url.success || !deviceAuthId || typeof code !== "string" || !/^[a-z0-9-]{1,64}$/i.test(code)) {
    throw new Error("kimi_device_challenge_invalid");
  }
  return {
    challenge: { kind: "device", code, url: url.data } as const,
    deviceAuthId, deviceId,
    intervalMs: Math.min(KIMI_DEVICE_TTL_MS, seconds(data.interval, 5) * 1000),
    ttlMs: Math.min(KIMI_DEVICE_TTL_MS, seconds(data.expires_in, KIMI_DEVICE_TTL_MS / 1000) * 1000),
  };
}

export async function pollKimiDeviceLogin(fetchUpstream: typeof fetch,
  device: { deviceAuthId: string; deviceId?: string; intervalMs: number }, signal: AbortSignal, now: () => number,
) {
  if (!device.deviceId) return { state: "failed" } as const;
  const response = await post(fetchUpstream, kimiOAuth.endpoint, {
    device_code: device.deviceAuthId, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  }, device.deviceId, signal);
  const data = object(await response.json().catch(() => null));
  if (data.error === "access_denied" || data.error === "expired_token") return { state: "failed" } as const;
  if (data.error === "slow_down" || response.status === 429) {
    return { state: "pending", intervalMs: Math.min(KIMI_DEVICE_TTL_MS, device.intervalMs + 5000) } as const;
  }
  if (data.error === "authorization_pending" || response.status >= 500) {
    return { state: "pending", intervalMs: device.intervalMs } as const;
  }
  const access = credentialField(data.access_token);
  const refresh = credentialField(data.refresh_token);
  const lifetime = Number(data.expires_in);
  const expiresAt = now() / 1000 + lifetime;
  if (!response.ok || !access || !refresh || lifetime <= 0 || !Number.isFinite(expiresAt * 1000)) {
    return { state: "failed" } as const;
  }
  return { state: "ready", credential: Buffer.from(JSON.stringify({
    access_token: access, refresh_token: refresh, expires_at: expiresAt, expires_in: lifetime, device_id: device.deviceId,
  })) } as const;
}
