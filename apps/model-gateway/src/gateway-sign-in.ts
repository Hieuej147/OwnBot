import { randomUUID, webcrypto } from "node:crypto";
import {
  CLAUDE_SETUP_TOKEN_MAX_LENGTH, CODEX_DEVICE_VERIFICATION_URL, GATEWAY_API_KEY_MAX_LENGTH, PersonalGatewayProviderSchema, gatewaySignInAnswerContext,
  type GatewaySignInAnswer, type GatewaySignInCommand, type GatewaySignInResult,
  type GatewaySignInStatusResult, type PersonalGatewayProvider,
} from "@ownbot/contracts";
import type { GatewaySignInFlowData as Flow } from "@ownbot/db";
import type { createAccountStore } from "./account-store.ts";
import { CODEX_DEVICE_TTL_MS, pollCodexDeviceLogin, startCodexDeviceLogin } from "./codex-device-login.ts";
import { apiKeyCredential, personalKimiDeviceId } from "./credentials.ts";
import { gatewayCatalogPath, inferenceHeaders, upstreamRoute } from "./gateway.ts";
import { KIMI_DEVICE_TTL_MS, pollKimiDeviceLogin, startKimiDeviceLogin } from "./kimi-device-login.ts";

type Account = { userId: string; provider: PersonalGatewayProvider };
type Device = {
  challenge: { kind: "device"; code: string; url: string };
  deviceAuthId: string;
  deviceId?: string;
  intervalMs: number;
};
type Reply =
  | { status: 200; payload: GatewaySignInResult | GatewaySignInStatusResult }
  | { status: 204 | 404 | 409 | 502 };

const PASTE_TTL_MS = 10 * 60_000;
function signInKind(provider: PersonalGatewayProvider): Flow["kind"] {
  if (provider === "codex" || provider === "kimi") return "device";
  if (provider === "claude") return "claude_setup_token";
  return provider === "mistral" ? "mistral_api_key" : "api_key";
}
const LEASE_MS = 30_000;

export function createGatewaySignIn(
  store: Pick<NonNullable<ReturnType<typeof createAccountStore>>,
    "withSignInFlow" | "signInKey" | "sealDevice" | "openDevice" | "readForReconnect" | "replace" | "disconnect">,
  { claudeSetupToken = false, fetchUpstream = fetch, now = Date.now } = {},
) {
  // Postgres owns flow state. Controllers only shorten local cancellation.
  const active = new Map<string, AbortController>();

  function device(account: Account, flow: Flow): Device {
    const plaintext = store.openDevice(account, flow.id, flow.deviceSecret!);
    try {
      const { code, deviceAuthId, url, deviceId } = JSON.parse(plaintext.toString()) as {
        code: string; deviceAuthId: string; url?: string; deviceId?: string;
      };
      return {
        challenge: { kind: "device", code, url: url ?? CODEX_DEVICE_VERIFICATION_URL },
        deviceAuthId, deviceId, intervalMs: flow.intervalMs!,
      };
    } finally { plaintext.fill(0); }
  }

  async function result(account: Account, flow: Flow, state: GatewaySignInResult["state"], time: number): Promise<Reply> {
    let challenge: GatewaySignInResult["challenge"];
    if (state === "connecting" && flow.status === "connecting") {
      if (flow.kind === "device") challenge = device(account, flow).challenge;
      else {
        const key = await store.signInKey();
        if (key.id !== flow.keyId) return { status: 502 };
        challenge = { kind: flow.kind, publicKey: key.publicKey };
      }
    }
    const nextPollAt = flow.leaseUntil && flow.intervalMs
      ? Math.max(flow.nextPollAt ?? 0, Math.min(flow.leaseUntil, time + flow.intervalMs))
      : flow.nextPollAt;
    return { status: 200, payload: {
      id: flow.id, expiresAt: flow.expiresAt, state,
      ...(challenge ? { challenge } : {}),
      ...(state === "connecting" && nextPollAt !== null
        ? { pollAfterMs: Math.max(250, Math.min(flow.expiresAt, nextPollAt) - time) } : {}),
    } };
  }

  async function validateAnswer(provider: PersonalGatewayProvider, flow: Flow, answer: GatewaySignInAnswer, signal: AbortSignal) {
    const shared = await store.signInKey();
    if (shared.id !== flow.keyId) return;
    const key = await webcrypto.subtle.unwrapKey("raw", Uint8Array.from(Buffer.from(answer.wrappedKey, "base64")), shared.privateKey,
      "RSA-OAEP", { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
    const plaintext = Buffer.from(await webcrypto.subtle.decrypt({
      name: "AES-GCM", iv: Uint8Array.from(Buffer.from(answer.iv, "base64")),
      additionalData: gatewaySignInAnswerContext(flow.id, answer.nonce),
    }, key, Uint8Array.from(Buffer.from(answer.ciphertext, "base64"))));
    try {
      const access = plaintext.toString("utf8");
      const validationSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      let response: Response;
      if (flow.kind === "mistral_api_key" || flow.kind === "api_key") {
        if (access.length > GATEWAY_API_KEY_MAX_LENGTH) return;
        const key = apiKeyCredential(provider, access);
        if (!key) return;
        const mode = "personal_gateway";
        const path = gatewayCatalogPath(provider, mode);
        const endpoint = upstreamRoute(provider, mode, "GET", path, key.piBackend);
        if (!endpoint) return;
        response = await fetchUpstream(endpoint, {
          method: "GET", redirect: "error", cache: "no-store", signal: validationSignal,
          headers: inferenceHeaders(provider, { mode, ...key }, { accept: "application/json" }, path),
        });
      } else {
        if (access.length > CLAUDE_SETUP_TOKEN_MAX_LENGTH || !/^sk-ant-oat01-[a-z0-9_-]+$/i.test(access)) return;
        const endpoint = upstreamRoute("claude", "personal_gateway", "POST", "/v1/messages/count_tokens?beta=true")!;
        response = await fetchUpstream(endpoint, {
          method: "POST", redirect: "error", cache: "no-store", signal: validationSignal,
          headers: inferenceHeaders("claude", { mode: "personal_gateway", access }, {
            "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "claude-code-20250219", "x-app": "cli",
          }),
          body: JSON.stringify({ model: "claude-haiku-4-5", messages: [{ role: "user", content: "ping" }] }),
        });
      }
      await response.body?.cancel();
      if (response.ok) return Buffer.from(plaintext);
    } finally {
      plaintext.fill(0);
    }
  }

  async function initializeDevice(account: Account, signal: AbortSignal): Promise<Device & { ttlMs: number } | undefined> {
    if (account.provider === "codex") return startCodexDeviceLogin(fetchUpstream, signal);
    if (account.provider !== "kimi") return;
    const stored = await store.readForReconnect(account);
    let deviceId: string | undefined;
    if (stored) {
      try { deviceId = personalKimiDeviceId(stored.credential); }
      finally { stored.credential.fill(0); }
    }
    return startKimiDeviceLogin(fetchUpstream, signal, deviceId);
  }

  async function start(account: Account, session: string, requestSignal: AbortSignal): Promise<Reply> {
    const reservation = await store.withSignInFlow(account, async ({ current, metadata, now: time, save, allowStart }) => {
      if (current?.session === session && current.status !== "ready" && current.status !== "answered") {
        if (current.status === "connecting") return { flow: current, time } as const;
        if (current.leaseUntil! > time) return { conflict: true } as const;
      }
      if (current?.status === "answered" && current.leaseUntil! > time) return { conflict: true } as const;
      if ((!current || current.status === "ready") && !await allowStart()) return { conflict: true } as const;
      const flow: Flow = {
        id: randomUUID(), session, generation: metadata.generation,
        kind: signInKind(account.provider), status: "starting",
        expiresAt: time + (account.provider === "codex" ? CODEX_DEVICE_TTL_MS
          : account.provider === "kimi" ? KIMI_DEVICE_TTL_MS : PASTE_TTL_MS),
        intervalMs: null, nextPollAt: null, deviceSecret: null, keyId: null,
        leaseId: randomUUID(), leaseUntil: time + LEASE_MS,
      };
      await save(flow);
      return { flow, time, reserved: true, replaced: current?.id } as const;
    });
    if (!reservation) return { status: 404 };
    if ("conflict" in reservation) return { status: 409 };
    const { flow, time } = reservation;
    if (!("reserved" in reservation)) return result(account, flow, "connecting", time);
    if (reservation.replaced) active.get(reservation.replaced)?.abort();
    const controller = new AbortController();
    active.set(flow.id, controller);
    const signal = AbortSignal.any([controller.signal, requestSignal, AbortSignal.timeout(LEASE_MS - 5000)]);
    try {
      const initialized = await initializeDevice(account, signal);
      const key = initialized ? undefined : await store.signInKey();
      signal.throwIfAborted();
      const saved = await store.withSignInFlow(account, async ({ current, now: currentTime, save, remove }) => {
        if (!owns(current, flow, currentTime)) return;
        const expiresAt = Math.min(flow.expiresAt, currentTime + (initialized?.ttlMs ?? PASTE_TTL_MS));
        if (expiresAt <= currentTime) { await remove(); return; }
        const secret = initialized && Buffer.from(JSON.stringify({
          code: initialized.challenge.code, deviceAuthId: initialized.deviceAuthId,
          url: initialized.challenge.url, deviceId: initialized.deviceId,
        }));
        try {
          const connected: Flow = {
            ...flow, status: "connecting", expiresAt, intervalMs: initialized?.intervalMs ?? null,
            nextPollAt: initialized ? currentTime + initialized.intervalMs : null,
            deviceSecret: secret ? store.sealDevice(account, flow.id, secret) : null,
            keyId: key?.id ?? null, leaseId: null, leaseUntil: null,
          };
          await save(connected);
          return { flow: connected, time: currentTime };
        } finally { secret?.fill(0); }
      });
      return saved ? result(account, saved.flow, "connecting", saved.time) : result(account, flow, "needs_reconnect", time);
    } catch {
      await finish(account, flow);
      return { status: 502 };
    } finally { active.delete(flow.id); }
  }

  function owns(current: Flow | undefined, flow: Flow, time: number) {
    return current && current.id === flow.id && current.leaseId === flow.leaseId && current.leaseUntil! > time;
  }

  function finish(account: Account, flow: Flow, intervalMs?: number) {
    return store.withSignInFlow(account, async ({ current, now: time, save, remove }) => {
      if (!owns(current, flow, time)) return;
      if (intervalMs === undefined) { await remove(); return; }
      const pending: Flow = {
        ...flow, intervalMs, nextPollAt: time + intervalMs, leaseId: null, leaseUntil: null,
      };
      await save(pending);
      return { flow: pending, time };
    });
  }

  async function execute(command: GatewaySignInCommand, requestSignal = new AbortController().signal): Promise<Reply> {
    if (command.action === "status") {
      const payload: GatewaySignInStatusResult = {};
      await Promise.all(PersonalGatewayProviderSchema.options.map(async (provider) => {
        const status = await store.withSignInFlow({ userId: command.userId, provider }, async ({ metadata, current, now: time }) => {
          const canConnect = provider !== "claude" || claudeSetupToken;
          if (!canConnect && metadata.status !== "ready") return;
          const connecting = canConnect && current?.session === command.session && (current.status === "connecting"
            || ((current.status === "starting" || current.status === "answered") && current.leaseUntil! > time));
          // Without a stored sign-in there is nothing to reconnect: never connected, or disconnected.
          const idle = metadata.status === "ready" ? "ready" : metadata.stored ? "needs_reconnect" : "not_connected";
          return { canConnect, state: connecting ? "connecting" : idle } as const;
        });
        if (status) payload[provider] = status;
      }));
      return { status: 200, payload };
    }

    const { userId, provider, session } = command;
    const account = { userId, provider };
    if (command.action === "disconnect") {
      await store.disconnect(account);
      return { status: 204 };
    }
    if (provider === "claude" && !claudeSetupToken) return { status: 404 };
    if (command.action === "start") return start(account, session, requestSignal);

    const claim = await store.withSignInFlow(account, async ({ current, now: time, save, remove }) => {
      if (!current || current.session !== session || current.id !== command.flowId || current.status === "starting") return;
      if (command.action === "cancel") {
        if (current.status === "ready") return;
        await remove();
        return { cancelled: true } as const;
      }
      if (command.action === "answer" && (current.kind === "device" || current.status !== "connecting")) return;
      if (current.status === "ready") return { flow: current, time } as const;
      if (current.status === "answered" && current.leaseUntil! <= time) {
        await remove();
        return { flow: current, time, expired: true } as const;
      }
      if ((current.leaseUntil ?? 0) > time ||
        (command.action === "poll" && (current.kind !== "device" || current.nextPollAt! > time))) {
        return { flow: current, time } as const;
      }
      const flow: Flow = {
        ...current, status: command.action === "answer" ? "answered" : "connecting",
        leaseId: randomUUID(), leaseUntil: time + LEASE_MS,
      };
      await save(flow);
      return { flow, time, claimed: true } as const;
    });
    if (!claim) return { status: 404 };
    if ("cancelled" in claim) {
      active.get(command.flowId)?.abort();
      return { status: 204 };
    }
    const { flow, time } = claim;
    if (!("claimed" in claim)) {
      return result(account, flow, "expired" in claim ? "needs_reconnect" : flow.status === "ready" ? "ready" : "connecting", time);
    }

    const controller = new AbortController();
    active.set(flow.id, controller);
    const signal = AbortSignal.any([controller.signal, requestSignal,
      AbortSignal.timeout(Math.max(0, Math.min(LEASE_MS - 5000, flow.expiresAt - time)))]);
    try {
      let credential: Buffer | undefined;
      if (command.action === "answer") {
        credential = await validateAnswer(provider, flow, command.answer, signal);
      } else {
        const challenge = device(account, flow);
        const polled = account.provider === "kimi"
          ? await pollKimiDeviceLogin(fetchUpstream, challenge, signal, now)
          : await pollCodexDeviceLogin(fetchUpstream, challenge, signal, now, async () =>
            !!await store.withSignInFlow(account, async ({ current, now: currentTime }) => owns(current, flow, currentTime)));
        if (polled.state === "pending") {
          const pending = await finish(account, flow, polled.intervalMs);
          if (pending) return result(account, pending.flow, "connecting", pending.time);
        }
        if (polled.state === "ready") credential = polled.credential;
      }
      if (credential) {
        try {
          signal.throwIfAborted();
          if (await store.replace(account, flow.generation, credential, { id: flow.id, leaseId: flow.leaseId! })) {
            return result(account, flow, "ready", time);
          }
        } finally { credential.fill(0); }
      }
    } catch {
      if (flow.kind === "device" && !controller.signal.aborted) {
        const pending = await finish(account, flow, flow.intervalMs!);
        if (pending) return result(account, pending.flow, "connecting", pending.time);
      }
    } finally {
      if (active.get(flow.id) === controller) active.delete(flow.id);
    }
    await finish(account, flow);
    return result(account, flow, "needs_reconnect", time);
  }

  return { execute };
}
