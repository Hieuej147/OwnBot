import { createCipheriv, createPublicKey, publicEncrypt, randomBytes, webcrypto } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  GatewaySignInFlowSchema, gatewaySignInAnswerContext, type GatewaySignInCommand,
} from "@ownbot/contracts";
import { modelGatewayServiceToken } from "@ownbot/runner/executor/model-gateway.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { expect, test, vi } from "vitest";
import type { GatewaySignInFlowData } from "@ownbot/db";
import type { createAccountStore } from "./account-store.ts";
import { ownerCredentials } from "./credentials.ts";
import { createGatewaySignIn } from "./gateway-sign-in.ts";
import { createModelGateway } from "./gateway.ts";

const scope = { userId: crypto.randomUUID(), session: "a".repeat(64), provider: "codex" } as const;
const deviceStart = () => Response.json({
  device_auth_id: "fixture-private-device-id", usercode: "FIXTURE-123", interval: "2", expires_in: 120,
});
const fixtureJwt = (payload: object) => "fixture." + Buffer.from(JSON.stringify(payload)).toString("base64url") + ".fixture";
const signer = { key: "fixture-signing-key".repeat(3), deployment: "fixture" };

function fixture(fetchUpstream: typeof fetch, claudeSetupToken = false) {
  let time = Date.now();
  const status = { generation: 0, status: "needs_reconnect" as const };
  const flows = new Map<string, GatewaySignInFlowData>();
  const withSignInFlow: NonNullable<ReturnType<typeof createAccountStore>>["withSignInFlow"] = async (account, work) => {
    const key = JSON.stringify([account.userId, account.provider]);
    const current = flows.get(key);
    return work({
      now: time, current: current && current.expiresAt > time ? current : undefined, metadata: status,
      save: async (flow) => { flows.set(key, flow); },
      remove: async () => { flows.delete(key); },
      allowStart: async () => true,
    });
  };
  let keys: ReturnType<NonNullable<ReturnType<typeof createAccountStore>>["signInKey"]> | undefined;
  async function signInKey() {
    const pair = await webcrypto.subtle.generateKey({
      name: "RSA-OAEP", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256",
    }, false, ["wrapKey", "unwrapKey"]);
    const publicKey = Buffer.from(await webcrypto.subtle.exportKey("spki", pair.publicKey)).toString("base64");
    return { id: crypto.randomUUID(), publicKey, privateKey: pair.privateKey };
  }
  const store = {
    withSignInFlow,
    signInKey: () => keys ??= signInKey(),
    sealDevice: (_account: unknown, _id: string, value: Buffer) => value.toString("base64"),
    openDevice: (_account: unknown, _id: string, value: string) => Buffer.from(value, "base64"),
    replace: vi.fn(async (_account: unknown, generation: number, _credential: Buffer) => ({ generation: generation + 1, revision: 1 })),
    disconnect: vi.fn(async () => undefined),
  };
  const options = { fetchUpstream, claudeSetupToken, now: () => time };
  const signIn = createGatewaySignIn(store, options);
  return {
    execute: signIn.execute, signIn, store, restart: () => createGatewaySignIn(store, options),
    advance: (ms: number) => { time += ms; },
  };
}

async function start(execute: ReturnType<typeof fixture>["execute"], provider: "codex" | "claude" = "codex") {
  const reply = await execute({ ...scope, provider, action: "start" });
  if (reply.status !== 200) throw new Error("Device login failed to start");
  return GatewaySignInFlowSchema.parse(reply.payload);
}

test("Codex honors authorization_pending and slow_down before exchanging and storing auth.json", async () => {
  const access = fixtureJwt({ exp: Date.now() / 1000 + 3600 });
  const id = fixtureJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-workspace" } });
  const refresh = "fixture-private-refresh-token";
  const responses = [
    Response.json({ error: "authorization_pending" }, { status: 403 }),
    Response.json({ error: "slow_down" }, { status: 429, headers: { "retry-after": "9" } }),
    Response.json({ authorization_code: "fixture-authorization", code_verifier: "fixture-verifier" }),
  ];
  const upstream = vi.fn<typeof fetch>(async (target, init) => {
    expect(init?.redirect).toBe("error");
    switch (String(target)) {
      case "https://auth.openai.com/api/accounts/deviceauth/usercode":
        expect(JSON.parse(String(init?.body))).toEqual({ client_id: "app_EMoamEEZ73f0CkXaXp7hrann" });
        return deviceStart();
      case "https://auth.openai.com/api/accounts/deviceauth/token":
        expect(JSON.parse(String(init?.body))).toEqual({ device_auth_id: "fixture-private-device-id", user_code: "FIXTURE-123" });
        return responses.shift()!;
      case "https://auth.openai.com/oauth/token":
        expect(Object.fromEntries(init?.body as URLSearchParams)).toEqual({
          client_id: "app_EMoamEEZ73f0CkXaXp7hrann", grant_type: "authorization_code",
          redirect_uri: "https://auth.openai.com/deviceauth/callback", code: "fixture-authorization", code_verifier: "fixture-verifier",
        });
        return Response.json({ id_token: id, access_token: access, refresh_token: refresh });
      default:
        throw new Error("Unexpected OAuth endpoint");
    }
  });
  const { execute, store, advance } = fixture(upstream);
  let stored: unknown;
  store.replace.mockImplementation(async (_account, generation, credential) => {
    stored = JSON.parse(credential.toString());
    return { generation: generation + 1, revision: 1 };
  });
  const logs = captureLogs();
  try {
    const flow = await start(execute);
    expect(flow).toMatchObject({
      state: "connecting", pollAfterMs: 2000,
      challenge: { url: "https://auth.openai.com/codex/device", code: "FIXTURE-123" },
    });
    const poll = () => execute({ ...scope, action: "poll", flowId: flow.id });
    await poll();
    expect(upstream).toHaveBeenCalledTimes(1);
    advance(2000);
    expect(await poll()).toMatchObject({ status: 200, payload: { state: "connecting", pollAfterMs: 2000 } });
    advance(2000);
    expect(await poll()).toMatchObject({ status: 200, payload: { state: "connecting", pollAfterMs: 9000 } });
    advance(8999);
    await poll();
    expect(upstream).toHaveBeenCalledTimes(3);
    advance(1);
    const completed = await poll();
    expect(completed).toEqual({ status: 200, payload: { id: flow.id, expiresAt: flow.expiresAt, state: "ready" } });
    expect(stored).toEqual({
      auth_mode: "chatgpt", OPENAI_API_KEY: null, last_refresh: expect.any(String),
      tokens: { id_token: id, access_token: access, refresh_token: refresh, account_id: "fixture-workspace" },
    });
    const visible = JSON.stringify([flow, completed]) + logs.output();
    for (const secret of [id, access, refresh, "fixture-private-device-id", "fixture-authorization", "fixture-verifier"]) {
      expect(visible).not.toContain(secret);
    }
  } finally {
    logs.restore();
  }
});

test.each(["expired_token", "access_denied"])("Codex %s ends the flow without storing credentials", async (error) => {
  const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(deviceStart())
    .mockResolvedValueOnce(Response.json({ error }, { status: 403 }));
  const { execute, store, advance } = fixture(upstream);
  const { id } = await start(execute);
  advance(2000);
  const poll = () => execute({ ...scope, action: "poll", flowId: id });
  expect(await poll()).toMatchObject({ status: 200, payload: { state: "needs_reconnect" } });
  expect(await poll()).toEqual({ status: 404 });
  expect(store.replace).not.toHaveBeenCalled();
});

test("expiry and cancel discard the device flow after a gateway restart", async () => {
  const upstream = vi.fn<typeof fetch>(async () => deviceStart());
  const { execute, advance, restart } = fixture(upstream);
  const initial = await start(execute);
  const poll = { ...scope, action: "poll", flowId: initial.id } as const;
  expect(await restart().execute(poll)).toMatchObject({ status: 200, payload: { state: "connecting" } });
  expect(await execute({ ...poll, userId: crypto.randomUUID() })).toEqual({ status: 404 });
  expect(await execute({ ...poll, session: "b".repeat(64) })).toEqual({ status: 404 });
  expect(await execute({ ...poll, action: "cancel" })).toEqual({ status: 204 });
  expect(await execute(poll)).toEqual({ status: 404 });
  const next = await start(execute);
  expect(next.id).not.toBe(initial.id);
  advance(120_000);
  expect(await execute({ ...poll, flowId: next.id })).toEqual({ status: 404 });
  expect(upstream).toHaveBeenCalledTimes(2);
});

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

test("cancel aborts an active Codex poll before it can exchange or save credentials", async () => {
  const entered = barrier();
  const aborted = barrier();
  const upstream = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(deviceStart())
    .mockImplementationOnce(async (_url, init) => {
      const signal = init?.signal;
      signal?.addEventListener("abort", aborted.release, { once: true });
      entered.release();
      await aborted.promise;
      signal?.throwIfAborted();
      throw new Error("Expected the poll to be aborted");
    });
  const { execute, advance, store } = fixture(upstream);
  const { id } = await start(execute);
  advance(2000);
  const poll = { ...scope, action: "poll", flowId: id } as const;
  const pending = execute(poll);
  await entered.promise;
  expect(await execute({ ...poll, action: "cancel" })).toEqual({ status: 204 });
  await aborted.promise;
  expect(await pending).toMatchObject({ status: 200, payload: { state: "needs_reconnect" } });
  expect(await execute(poll)).toEqual({ status: 404 });
  expect(store.replace).not.toHaveBeenCalled();
});

test("Claude tokens are gated, validated once, and absent from responses and logs", async () => {
  const token = "sk-ant-oat01-fixture-setup-token";
  const entered = barrier();
  const release = barrier();
  const upstream = vi.fn<typeof fetch>(async (target, init) => {
    expect(String(target)).toBe("https://api.anthropic.com/v1/messages/count_tokens?beta=true");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
    expect(init?.redirect).toBe("error");
    entered.release();
    await release.promise;
    return Response.json({ input_tokens: 1, fixture_echo: token });
  });
  const claude = { ...scope, provider: "claude" } as const;
  expect(await fixture(upstream).execute({ ...claude, action: "start" })).toEqual({ status: 404 });
  const { signIn, store } = fixture(upstream, true);
  let stored: string | undefined;
  store.replace.mockImplementation(async (_account, generation, value) => {
    stored = value.toString();
    return { generation: generation + 1, revision: 1 };
  });
  const server = createModelGateway({
    ...signer, credentials: ownerCredentials({}, (_provider, refresh) => refresh()),
    authorize: async () => false, accountSignIn: signIn,
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const logs = captureLogs();
  try {
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/accounts/sign-in`;
    const command = (body: GatewaySignInCommand, bearer = modelGatewayServiceToken(signer.key, signer.deployment)) =>
      fetch(endpoint, { method: "POST", headers: { authorization: "Bearer " + bearer }, body: JSON.stringify(body) });
    const unauthorized = await command({ ...claude, action: "start" }, "wrong-token");
    expect(unauthorized.status).toBe(401);
    await unauthorized.body?.cancel();
    const started = await command({ ...claude, action: "start" });
    const flow = GatewaySignInFlowSchema.parse(await started.json());
    expect(started.headers.get("cache-control")).toBe("no-store");
    expect(flow.challenge?.kind).toBe("claude_setup_token");
    if (flow.challenge?.kind !== "claude_setup_token") throw new Error("Setup-token challenge missing");
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const nonce = "b".repeat(64);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(gatewaySignInAnswerContext(flow.id, nonce));
    const publicKey = createPublicKey({ key: Buffer.from(flow.challenge.publicKey, "base64"), format: "der", type: "spki" });
    const answer = {
      nonce, iv: iv.toString("base64"), wrappedKey: publicEncrypt({ key: publicKey, oaepHash: "sha256" }, key).toString("base64"),
      ciphertext: Buffer.concat([cipher.update(token), cipher.final(), cipher.getAuthTag()]).toString("base64"),
    };
    const submit = { ...claude, action: "answer", flowId: flow.id, answer } as const;
    const unauthorizedFlow = await command({ ...submit, userId: crypto.randomUUID() });
    expect(unauthorizedFlow.status).toBe(404);
    expect(await unauthorizedFlow.json()).toEqual({ error: "not_found" });
    const first = command(submit);
    await Promise.race([entered.promise, first.then(() => {
      if (upstream.mock.calls.length === 0) throw new Error("Token validation did not start");
    })]);
    const replay = await command(submit);
    expect(replay.status).toBe(404);
    expect(replay.headers.get("cache-control")).toBe("no-store");
    expect(await replay.json()).toEqual({ error: "not_found" });
    release.release();
    const completed = await first;
    expect(await completed.text()).not.toContain(token);
    expect(completed.headers.get("cache-control")).toBe("no-store");
    expect(upstream).toHaveBeenCalledOnce();
    expect(stored).toBe(token);
    expect(logs.output()).not.toContain(token);
  } finally {
    release.release();
    logs.restore();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
