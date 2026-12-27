import { randomUUID, webcrypto } from "node:crypto";
import {
  CLAUDE_SETUP_TOKEN_MAX_LENGTH, PersonalGatewayProviderSchema, gatewaySignInAnswerContext,
  type GatewaySignInAnswer, type GatewaySignInCommand, type GatewaySignInResult,
  type GatewaySignInStatusResult, type PersonalGatewayProvider,
} from "@ownbot/contracts";
import type { createAccountStore } from "./account-store.ts";
import { CODEX_DEVICE_TTL_MS, pollCodexDeviceLogin, startCodexDeviceLogin } from "./codex-device-login.ts";
import { inferenceHeaders, upstreamRoute } from "./gateway.ts";

type Account = { userId: string; provider: PersonalGatewayProvider };
type Flow = {
  id: string;
  session: string;
  expiresAt: number;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  generation?: number;
  device?: Awaited<ReturnType<typeof startCodexDeviceLogin>>;
  publicKey?: string;
  nextPollAt?: number;
  busy: boolean;
  answered: boolean;
  writing?: Promise<unknown>;
};

type Reply =
  | { status: 200; payload: GatewaySignInResult | GatewaySignInStatusResult }
  | { status: 204 | 404 | 409 | 502 };

export function createGatewaySignIn(
  store: Pick<NonNullable<ReturnType<typeof createAccountStore>>, "metadata" | "replace" | "disconnect">,
  { claudeSetupToken = false, fetchUpstream = fetch, now = Date.now } = {},
) {
  const flows = new Map<string, Flow>();
  const disconnecting = new Set<string>();
  const ttl = 10 * 60_000;
  let claudeKeys: Promise<webcrypto.CryptoKeyPair> | undefined;
  const keys = () => claudeKeys ??= webcrypto.subtle.generateKey({
    name: "RSA-OAEP", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256",
  }, false, ["wrapKey", "unwrapKey"]);

  function end(key: string, flow: Flow) {
    if (flows.get(key) === flow) flows.delete(key);
    clearTimeout(flow.timer);
    flow.controller.abort();
  }

  function live(key: string) {
    const flow = flows.get(key);
    if (flow && flow.expiresAt <= now() && !flow.writing) {
      end(key, flow);
      return;
    }
    return flow;
  }

  function result(flow: Flow, state: GatewaySignInResult["state"]): Reply {
    const challenge = flow.device?.challenge ?? (flow.publicKey && !flow.answered
      ? { kind: "claude_setup_token" as const, publicKey: flow.publicKey } : undefined);
    return { status: 200, payload: {
      id: flow.id, expiresAt: flow.expiresAt, state,
      ...(state === "connecting" && challenge ? { challenge } : {}),
      ...(state === "connecting" && flow.device
        ? { pollAfterMs: Math.max(250, Math.min(flow.expiresAt, flow.nextPollAt ?? now()) - now()) } : {}),
    } };
  }

  async function validateClaude(flowId: string, answer: GatewaySignInAnswer, signal: AbortSignal) {
    const key = await webcrypto.subtle.unwrapKey("raw", Uint8Array.from(Buffer.from(answer.wrappedKey, "base64")), (await keys()).privateKey,
      "RSA-OAEP", { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
    const plaintext = Buffer.from(await webcrypto.subtle.decrypt({
      name: "AES-GCM", iv: Uint8Array.from(Buffer.from(answer.iv, "base64")),
      additionalData: gatewaySignInAnswerContext(flowId, answer.nonce),
    }, key, Uint8Array.from(Buffer.from(answer.ciphertext, "base64"))));
    try {
      const access = plaintext.toString("utf8");
      if (access.length > CLAUDE_SETUP_TOKEN_MAX_LENGTH || !/^sk-ant-oat01-[a-z0-9_-]+$/i.test(access)) return;
      const endpoint = upstreamRoute("claude", "personal_gateway", "POST", "/v1/messages/count_tokens?beta=true")!;
      const response = await fetchUpstream(endpoint, {
        method: "POST", redirect: "error", cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        headers: inferenceHeaders("claude", { mode: "personal_gateway", access }, {
          "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "claude-code-20250219", "x-app": "cli",
        }),
        body: JSON.stringify({ model: "claude-haiku-4-5", messages: [{ role: "user", content: "ping" }] }),
      });
      await response.body?.cancel();
      if (response.ok) return Buffer.from(plaintext);
    } finally {
      plaintext.fill(0);
    }
  }

  async function execute(command: GatewaySignInCommand, requestSignal = new AbortController().signal): Promise<Reply> {
    if (command.action === "status") {
      const payload: GatewaySignInStatusResult = {};
      await Promise.all(PersonalGatewayProviderSchema.options.map(async (provider) => {
        const account = { userId: command.userId, provider };
        const flow = live(JSON.stringify([account.userId, provider]));
        const metadata = await store.metadata(account);
        if (!metadata) return;
        const canConnect = provider === "codex" || claudeSetupToken;
        if (!canConnect && metadata.status !== "ready") return;
        payload[provider] = { canConnect, state: flow?.session === command.session
          ? "connecting" : metadata.status === "ready" ? "ready" : "needs_reconnect" };
      }));
      return { status: 200, payload };
    }

    const { userId, provider, session } = command;
    const account: Account = { userId, provider };
    const key = JSON.stringify([userId, provider]);
    const current = live(key);
    if (disconnecting.has(key)) return { status: 409 };

    if (command.action === "disconnect") {
      disconnecting.add(key);
      if (current) end(key, current);
      try {
        await current?.writing?.catch(() => undefined);
        await store.disconnect(account);
        return { status: 204 };
      } finally {
        disconnecting.delete(key);
      }
    }

    if (provider === "claude" && !claudeSetupToken) return { status: 404 };
    if (command.action === "start") {
      if (current?.session === session) {
        return current.generation === undefined || (!current.device && !current.publicKey)
          ? { status: 409 } : result(current, "connecting");
      }
      if (current?.writing || flows.size >= 1024) return { status: 409 };
      if (current) end(key, current);
      const controller = new AbortController();
      const maxTtl = provider === "codex" ? CODEX_DEVICE_TTL_MS : ttl;
      const flow: Flow = {
        id: randomUUID(), session, expiresAt: now() + maxTtl, controller, answered: false, busy: true,
        timer: setTimeout(() => { if (!flow.writing) end(key, flow); }, maxTtl).unref(),
      };
      flows.set(key, flow);
      const signal = AbortSignal.any([controller.signal, requestSignal]);
      try {
        const metadata = await store.metadata(account);
        if (!metadata) { end(key, flow); return { status: 404 }; }
        flow.generation = metadata.generation;
        if (provider === "codex") {
          flow.device = await startCodexDeviceLogin(fetchUpstream, signal);
          if (flow.device.ttlMs < maxTtl) {
            flow.expiresAt = Math.min(flow.expiresAt, now() + flow.device.ttlMs);
            clearTimeout(flow.timer);
            flow.timer = setTimeout(() => { if (!flow.writing) end(key, flow); }, Math.max(0, flow.expiresAt - now())).unref();
          }
          flow.nextPollAt = now() + flow.device.intervalMs;
        } else {
          flow.publicKey = Buffer.from(await webcrypto.subtle.exportKey("spki", (await keys()).publicKey)).toString("base64");
        }
        signal.throwIfAborted();
        if (flow.expiresAt <= now()) {
          end(key, flow);
          return result(flow, "needs_reconnect");
        }
        return result(flow, "connecting");
      } catch {
        end(key, flow);
        return { status: 502 };
      } finally {
        flow.busy = false;
      }
    }

    if (!current || current.session !== session || current.id !== command.flowId || current.generation === undefined) {
      return { status: 404 };
    }
    if (command.action === "cancel") {
      if (current.writing) return { status: 409 };
      end(key, current);
      return { status: 204 };
    }

    if (command.action === "answer" && (!current.publicKey || current.answered)) return { status: 404 };
    if (current.busy || (command.action === "poll" && (!current.device || now() < current.nextPollAt!))) {
      return result(current, "connecting");
    }
    current.busy = true;
    if (command.action === "answer") current.answered = true;
    const signal = AbortSignal.any([current.controller.signal, requestSignal]);
    let keepPolling = false;
    try {
      let credential: Buffer | undefined;
      if (command.action === "answer") {
        credential = await validateClaude(current.id, command.answer, signal);
      } else if (current.device) {
        const polled = await pollCodexDeviceLogin(fetchUpstream, current.device, signal, now);
        if (polled.state === "pending" && !signal.aborted && current.expiresAt > now()) {
          current.device.intervalMs = polled.intervalMs;
          current.nextPollAt = now() + polled.intervalMs;
          keepPolling = true;
          return result(current, "connecting");
        }
        if (polled.state === "ready") credential = polled.credential;
      }
      if (credential) {
        try {
          if (!signal.aborted && current.expiresAt > now()) {
            const write = store.replace(account, current.generation, credential);
            current.writing = write;
            if (await write) return result(current, "ready");
          }
        } finally {
          credential.fill(0);
        }
      }
      return result(current, "needs_reconnect");
    } catch {
      return result(current, "needs_reconnect");
    } finally {
      current.busy = false;
      if (!keepPolling) end(key, current);
    }
  }

  return { execute };
}
