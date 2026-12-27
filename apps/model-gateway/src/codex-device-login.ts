import { CODEX_DEVICE_VERIFICATION_URL } from "@ownbot/contracts";
import { codexOAuth, credentialField, jwtExpiry } from "./credentials.ts";

// Codex CLI rust-v0.160.1: codex-rs/login/src/device_code_auth.rs and server.rs
// define the endpoints and exchange. auth/storage.rs and token_data.rs define auth.json.
const DEVICE_API = "https://auth.openai.com/api/accounts/deviceauth";
const DEVICE_CALLBACK = "https://auth.openai.com/deviceauth/callback";
export const CODEX_DEVICE_TTL_MS = 15 * 60_000;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function seconds(value: unknown, fallback: number) {
  const number = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number >= 0 ? number : fallback;
}

type Device = { deviceAuthId: string; intervalMs: number; challenge: { code: string } };

async function post(fetchUpstream: typeof fetch, url: string, body: object | URLSearchParams, signal: AbortSignal) {
  const form = body instanceof URLSearchParams;
  return fetchUpstream(url, {
    method: "POST", redirect: "error", cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" },
    body: form ? body : JSON.stringify(body),
  });
}

export async function startCodexDeviceLogin(fetchUpstream: typeof fetch, signal: AbortSignal) {
  const response = await post(fetchUpstream, DEVICE_API + "/usercode", { client_id: codexOAuth.clientId }, signal);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("codex_device_start_failed");
  }
  const data = object(await response.json());
  const code = data.user_code ?? data.usercode;
  const deviceAuthId = credentialField(data.device_auth_id);
  if (!deviceAuthId || typeof code !== "string" || !/^[a-z0-9-]{1,64}$/i.test(code)) {
    throw new Error("codex_device_code_missing");
  }
  return {
    challenge: { kind: "device", code, url: CODEX_DEVICE_VERIFICATION_URL } as const,
    deviceAuthId,
    intervalMs: Math.min(CODEX_DEVICE_TTL_MS, Math.max(1000, seconds(data.interval, 5) * 1000)),
    ttlMs: Math.min(CODEX_DEVICE_TTL_MS, seconds(data.expires_in, CODEX_DEVICE_TTL_MS / 1000) * 1000),
  };
}

export async function pollCodexDeviceLogin(fetchUpstream: typeof fetch, device: Device, signal: AbortSignal, now: () => number,
  canExchange: () => Promise<boolean>,
) {
  const response = await post(fetchUpstream, DEVICE_API + "/token", {
    device_auth_id: device.deviceAuthId, user_code: device.challenge.code,
  }, signal);
  const payload = object(await response.json().catch(() => null));
  const value = payload.error;
  const code = typeof value === "string" ? value : object(value).code;
  if (code === "expired_token" || code === "access_denied") return { state: "failed" } as const;
  if (code === "slow_down" || response.status === 429) {
    const retryAfter = Number(response.headers.get("retry-after")) * 1000;
    return { state: "pending", intervalMs: Math.min(CODEX_DEVICE_TTL_MS,
      Math.ceil(Math.max(device.intervalMs + 5000, Number.isFinite(retryAfter) ? retryAfter : 0))) } as const;
  }
  // The pinned CLI also treats HTTP 403 and 404 as a device authorization still in progress.
  if (code === "authorization_pending" || response.status === 403 || response.status === 404) {
    return { state: "pending", intervalMs: device.intervalMs } as const;
  }
  if (!response.ok) return { state: "failed" } as const;

  const authorizationCode = credentialField(payload.authorization_code);
  const codeVerifier = credentialField(payload.code_verifier);
  if (!authorizationCode || !codeVerifier) return { state: "failed" } as const;
  signal.throwIfAborted();
  if (!await canExchange()) return { state: "failed" } as const;
  const exchanged = await post(fetchUpstream, codexOAuth.endpoint, new URLSearchParams({
    grant_type: "authorization_code", client_id: codexOAuth.clientId, redirect_uri: DEVICE_CALLBACK,
    code: authorizationCode, code_verifier: codeVerifier,
  }), signal);
  if (!exchanged.ok) {
    await exchanged.body?.cancel();
    return { state: "failed" } as const;
  }
  const tokens = object(await exchanged.json());
  const idToken = credentialField(tokens.id_token);
  const accessToken = credentialField(tokens.access_token);
  const refreshToken = credentialField(tokens.refresh_token);
  if (!idToken || !accessToken || !refreshToken || (jwtExpiry(accessToken) ?? 0) <= now()) return { state: "failed" } as const;
  const claims = object(JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")));
  const accountId = credentialField(object(claims["https://api.openai.com/auth"]).chatgpt_account_id);
  if (!accountId) return { state: "failed" } as const;
  return { state: "ready", credential: Buffer.from(JSON.stringify({
    auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { id_token: idToken, access_token: accessToken, refresh_token: refreshToken, account_id: accountId },
    last_refresh: new Date(now()).toISOString(),
  })) } as const;
}
