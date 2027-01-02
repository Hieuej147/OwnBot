import { createCipheriv, createPublicKey, publicEncrypt, randomBytes, webcrypto } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import {
  GatewaySignInFlowSchema, gatewaySignInAnswerContext, type GatewaySignInCommand, type GatewaySignInFlow, type PersonalGatewayProvider,
} from "@ownbot/contracts";
import { listModelGatewayCatalog, listPersonalGatewayCatalog, modelGatewayServiceToken, openModelGateway, sendGatewaySignIn } from "@ownbot/runner/executor/model-gateway.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { expect, test, vi } from "vitest";
import type { GatewaySignInFlowData } from "@ownbot/db";
import type { createAccountStore } from "./account-store.ts";
import { ownerCredentials, personalCredentials } from "./credentials.ts";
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
  const status = { generation: 0, status: "needs_reconnect" as string, stored: false };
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
    readForReconnect: async () => undefined,
    signInKey: () => keys ??= signInKey(),
    sealDevice: (_account: unknown, _id: string, value: Buffer) => value.toString("base64"),
    openDevice: (_account: unknown, _id: string, value: string) => Buffer.from(value, "base64"),
    replace: vi.fn(async (_account: unknown, generation: number, _credential: Buffer) => ({ generation: generation + 1, revision: 1 })),
    disconnect: vi.fn(async () => undefined),
  };
  const options = { fetchUpstream, claudeSetupToken, now: () => time };
  const signIn = createGatewaySignIn(store, options);
  return {
    execute: signIn.execute, signIn, store, status, restart: () => createGatewaySignIn(store, options),
    advance: (ms: number) => { time += ms; },
  };
}

async function start(execute: ReturnType<typeof fixture>["execute"], provider: PersonalGatewayProvider = "codex") {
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

test("a row needs a reconnect only when a stored sign-in stopped working", async () => {
  const { execute, status } = fixture(async () => { throw new Error("unexpected upstream call"); });
  const rows = async () => { const reply = await execute({ userId: scope.userId, session: scope.session, action: "status" }); return "payload" in reply ? reply.payload : undefined; };
  expect(await rows()).toMatchObject({ codex: { state: "not_connected", canConnect: true } });
  status.stored = true;
  expect(await rows()).toMatchObject({ codex: { state: "needs_reconnect" } });
  status.status = "ready";
  expect(await rows()).toMatchObject({ codex: { state: "ready" } });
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


function encryptCredential(flow: GatewaySignInFlow, token: string) {
  if (!flow.challenge || flow.challenge.kind === "device") throw new Error("Encrypted challenge missing");
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const nonce = "b".repeat(64);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(gatewaySignInAnswerContext(flow.id, nonce));
  const publicKey = createPublicKey({ key: Buffer.from(flow.challenge.publicKey, "base64"), format: "der", type: "spki" });
  return {
    nonce, iv: iv.toString("base64"), wrappedKey: publicEncrypt({ key: publicKey, oaepHash: "sha256" }, key).toString("base64"),
    ciphertext: Buffer.concat([cipher.update(token), cipher.final(), cipher.getAuthTag()]).toString("base64"),
  };
}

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
    const answer = encryptCredential(flow, token);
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

const kimiScope = { ...scope, provider: "kimi" } as const;
const kimiVerificationUrl = "https://www.kimi.com/code/device?user_code=FIXTURE-123";
const kimiDeviceStart = (expiresIn = 120) => Response.json({
  device_code: "fixture-private-kimi-code", user_code: "FIXTURE-123",
  verification_uri_complete: kimiVerificationUrl, interval: 2, expires_in: expiresIn,
});

test.each([
  { provider: "codex", startResponse: deviceStart },
  { provider: "kimi", startResponse: kimiDeviceStart },
] as const)("cancel aborts an active $provider poll before it can save credentials", async ({ provider, startResponse }) => {
  const entered = barrier();
  const aborted = barrier();
  const upstream = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(startResponse())
    .mockImplementationOnce(async (_url, init) => {
      const signal = init?.signal;
      signal?.addEventListener("abort", aborted.release, { once: true });
      entered.release();
      await aborted.promise;
      signal?.throwIfAborted();
      throw new Error("Expected the poll to be aborted");
    });
  const { execute, advance, store } = fixture(upstream);
  const { id } = await start(execute, provider);
  advance(2000);
  const poll = { ...scope, provider, action: "poll", flowId: id } as const;
  const pending = execute(poll);
  await entered.promise;
  expect(await execute({ ...poll, action: "cancel" })).toEqual({ status: 204 });
  await aborted.promise;
  expect(await pending).toMatchObject({ status: 200, payload: { state: "needs_reconnect" } });
  expect(await execute(poll)).toEqual({ status: 404 });
  expect(store.replace).not.toHaveBeenCalled();
});

test("Kimi resumes a pending device login and stores the account device ID with the OAuth credential", async () => {
  const responses = [
    kimiDeviceStart(), Response.json({ error: "authorization_pending" }, { status: 400 }),
    Response.json({ access_token: "fixture-kimi-access", refresh_token: "fixture-kimi-refresh", expires_in: 3600 }),
  ];
  let deviceId: string | null = null;
  const upstream = vi.fn<typeof fetch>(async (url, init) => {
    const headers = new Headers(init?.headers);
    const form = new URLSearchParams(String(init?.body));
    expect(form.get("client_id")).toBe("17e5f671-d194-4dfb-9706-5516cb48c098");
    expect(headers.get("x-msh-platform")).toBe("kimi_cli");
    expect(headers.get("x-msh-version")).toBe("1.52.0");
    expect(init?.redirect).toBe("error");
    if (deviceId === null) {
      expect(String(url)).toBe("https://auth.kimi.com/api/oauth/device_authorization");
      deviceId = headers.get("x-msh-device-id");
      expect(deviceId).toMatch(/^[a-f0-9]{32}$/);
    } else {
      expect(String(url)).toBe("https://auth.kimi.com/api/oauth/token");
      expect(headers.get("x-msh-device-id")).toBe(deviceId);
      expect(form.get("device_code")).toBe("fixture-private-kimi-code");
      expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
    }
    return responses.shift()!;
  });
  const { execute, store, advance, restart } = fixture(upstream);
  let saved: unknown;
  store.replace.mockImplementation(async (_account, generation, value) => {
    saved = JSON.parse(value.toString());
    return { generation: generation + 1, revision: 1 };
  });
  const flow = await start(execute, "kimi");
  expect(flow.challenge).toEqual({ kind: "device", code: "FIXTURE-123", url: kimiVerificationUrl });
  expect(JSON.stringify(flow)).not.toContain("fixture-private-kimi-code");
  const poll = { ...kimiScope, action: "poll", flowId: flow.id } as const;
  expect(await execute(poll)).toMatchObject({ payload: { state: "connecting", pollAfterMs: 2000 } });
  expect(upstream).toHaveBeenCalledTimes(1);
  advance(2000);
  expect(await execute(poll)).toMatchObject({ payload: { state: "connecting" } });
  advance(2000);
  expect(await restart().execute(poll)).toMatchObject({ payload: { state: "ready" } });
  expect(saved).toMatchObject({ device_id: deviceId, access_token: "fixture-kimi-access", refresh_token: "fixture-kimi-refresh" });
});

test.each(["expired_token", "access_denied"])("Kimi %s ends the flow without persisting a credential", async (error) => {
  const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(kimiDeviceStart())
    .mockResolvedValueOnce(Response.json({ error }, { status: 400 }));
  const { execute, store, advance } = fixture(upstream);
  const { id } = await start(execute, "kimi");
  advance(2000);
  expect(await execute({ ...kimiScope, action: "poll", flowId: id })).toMatchObject({ payload: { state: "needs_reconnect" } });
  expect(store.replace).not.toHaveBeenCalled();
});

test("an expired Kimi flow does not send another poll", async () => {
  const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(kimiDeviceStart(2));
  const { execute, advance } = fixture(upstream);
  const { id } = await start(execute, "kimi");
  advance(2000);
  expect(await execute({ ...kimiScope, action: "poll", flowId: id })).toEqual({ status: 404 });
  expect(upstream).toHaveBeenCalledOnce();
});

test.each([200, 401])("a Mistral key validated with HTTP %s stays out of replies and logs", async (status) => {
  const provider = { ...scope, provider: "mistral" } as const;
  const key = "fixture-mistral-personal-key";
  const upstream = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe("https://api.mistral.ai/v1/models");
    expect(init?.method).toBe("GET");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + key);
    return Response.json({ fixture_echo: key }, { status });
  });
  const { signIn, store } = fixture(upstream);
  const server = createModelGateway({
    ...signer, credentials: ownerCredentials({}, (_provider, refresh) => refresh()),
    authorize: async () => false, accountSignIn: signIn,
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const logs = captureLogs();
  try {
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/accounts/sign-in`;
    const command = (body: GatewaySignInCommand) => fetch(endpoint, { method: "POST", headers: {
      authorization: "Bearer " + modelGatewayServiceToken(signer.key, signer.deployment),
    }, body: JSON.stringify(body) });
    const startResponse = await command({ ...provider, action: "start" });
    const flow = GatewaySignInFlowSchema.parse(await startResponse.json());
    expect(flow.challenge?.kind).toBe("mistral_api_key");
    expect(upstream).not.toHaveBeenCalled();
    const answer = encryptCredential(flow, key);
    const reply = await command({ ...provider, action: "answer", flowId: flow.id, answer });
    const body = await reply.text();
    expect(JSON.parse(body)).toMatchObject({ state: status === 200 ? "ready" : "needs_reconnect" });
    expect(upstream).toHaveBeenCalledOnce();
    expect(store.replace).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    expect(body + logs.output()).not.toContain(key);
  } finally {
    logs.restore();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test.each([
  { provider: "pi", name: "ANTHROPIC_API_KEY", backend: "anthropic", base: "https://api.anthropic.com/v1",
    route: "/v1/messages", upstreamRoute: "/messages", header: "x-api-key", model: "claude-fixture", id: "anthropic/claude-fixture" },
  { provider: "pi", name: "OPENROUTER_API_KEY", backend: "openrouter", base: "https://openrouter.ai/api/v1",
    route: "/v1/chat/completions", upstreamRoute: "/chat/completions", header: "authorization", model: "org/fixture", id: "openrouter/org/fixture" },
  { provider: "opencode", base: "https://opencode.ai/inference/go/v1", route: "/v1/chat/completions",
    upstream: "https://opencode.ai/inference/go/openai/v1/chat/completions", header: "authorization", model: "fixture", id: "opencode-go/fixture" },
  { provider: "opencode", base: "https://opencode.ai/inference/go/v1", route: "/v1/messages",
    upstream: "https://opencode.ai/inference/go/anthropic/v1/messages", header: "x-api-key", catalogHeader: "authorization",
    model: "fixture", id: "opencode-go/fixture" },
  { provider: "deepseek", base: "https://api.deepseek.com/v1", route: "/v1/chat/completions",
    upstreamRoute: "/chat/completions", header: "authorization", model: "deepseek-fixture", id: "deepseek-fixture" },
  { provider: "openrouter", base: "https://openrouter.ai/api/v1", route: "/v1/chat/completions",
    upstreamRoute: "/chat/completions", header: "authorization", model: "org/fixture", id: "org/fixture" },
  { provider: "inception", base: "https://api.inceptionlabs.ai/v1", route: "/v1/chat/completions",
    upstreamRoute: "/chat/completions", header: "authorization", model: "mercury-3", id: "mercury-3" },
  { provider: "copilot", base: "https://api.openai.com/v1", route: "/v1/responses",
    upstreamRoute: "/responses", header: "authorization", model: "gpt-fixture", id: "gpt-fixture" },
  { provider: "antigravity", base: "https://generativelanguage.googleapis.com/v1beta", route: "/v1beta/models/gemini-fixture:generateContent",
    upstreamRoute: "/models/gemini-fixture:generateContent", header: "x-goog-api-key", model: "gemini-fixture", id: "gemini-fixture" },
] as const)("$provider signs in and relays its catalog and $route in both API-key modes", async (row) => {
  const { provider, base, route, header, model, id } = row;
  const key = "fake-provider-api-key";
  const cliKey = "fake-computer-placeholder";
  const answerKey = "name" in row ? row.name + "=" + key : key;
  const storedOwnerKey = provider === "copilot" ? "OPENAI_API_KEY=" + key : answerKey;
  const inferenceUrl = "upstream" in row ? row.upstream : base + row.upstreamRoute;
  const home = await mkdtemp(join(tmpdir(), "ownbot-api-key-flow-"));
  const socketPath = join(home, "gateway.sock");
  const seen: string[] = [];
  const upstream: typeof fetch = async (url, init) => {
    seen.push(String(url));
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const isCatalog = String(url) === base + "/models";
    expect(String(url)).toBe(isCatalog ? base + "/models" : inferenceUrl);
    expect(init?.method ?? "GET").toBe(isCatalog ? "GET" : "POST");
    const headers = new Headers(init?.headers);
    const expected: string = (isCatalog && "catalogHeader" in row && row.catalogHeader) || header;
    expect(headers.get(expected)).toBe(expected === "authorization" ? "Bearer " + key : key);
    for (const other of ["authorization", "x-api-key", "x-goog-api-key"]) {
      if (other !== expected) expect(headers.has(other)).toBe(false);
    }
    if (expected === "x-api-key") expect(headers.get("anthropic-version")).toBe("2023-06-01");
    if (!isCatalog) return Response.json({ text: key }, { headers: { "x-upstream-echo": key, "x-codex-primary-echo": key } });
    const payload = provider === "antigravity"
      ? { models: [{ name: "models/" + model, displayName: key, supportedGenerationMethods: ["generateContent"] }] }
      : { data: [{ id: model, name: key }] };
    return Response.json(payload);
  };
  const { store, signIn } = fixture(upstream);
  let stored: string | undefined;
  store.replace.mockImplementation(async (account, generation, credential) => {
    expect(account).toEqual({ userId: scope.userId, provider });
    stored = credential.toString();
    return { generation: generation + 1, revision: 1 };
  });
  const read = vi.fn(async () => stored ? { generation: 1, revision: 1, credential: Buffer.from(stored) } : undefined);
  const refresh = vi.fn(async () => { throw new Error("Unexpected API key refresh"); });
  const authorizeCatalog = vi.fn(async () => true);
  const server = createModelGateway({
    ...signer, credentials: ownerCredentials({ [provider]: home }, (_provider, work) => work()),
    authorize: async () => true,
    accountSignIn: signIn, personal: { credentials: personalCredentials({ read, refresh }), authorizeCatalog },
    fetchUpstream: upstream,
  });
  const logs = captureLogs();
  try {
    await writeFile(join(home, ".ownbot-api-key"), storedOwnerKey, { mode: 0o600 });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socketPath, resolve));
    vi.stubEnv("MODEL_GATEWAY_ENABLED", "true");
    vi.stubEnv("MODEL_GATEWAY_KEY", signer.key);
    vi.stubEnv("SANDBOX_DEPLOYMENT", signer.deployment);
    vi.stubEnv("MODEL_GATEWAY_SOCKET", socketPath);
    vi.stubEnv("MODEL_GATEWAY_URL", undefined);
    const signal = new AbortController().signal;
    const account = { ...scope, provider };
    const start = await sendGatewaySignIn({ ...account, action: "start" }, signal);
    const flow = GatewaySignInFlowSchema.parse(await start?.json());
    expect(flow.challenge?.kind).toBe("api_key");
    expect(seen).toEqual([]);
    const answer = await sendGatewaySignIn({
      ...account, action: "answer", flowId: flow.id, answer: encryptCredential(flow, answerKey),
    }, signal);
    const body = await answer?.text();
    expect(body).not.toContain(key);
    expect(GatewaySignInFlowSchema.parse(JSON.parse(body!)).state).toBe("ready");
    expect(stored).toBe(answerKey);
    expect(seen).toEqual([base + "/models"]);

    const run = { userId: scope.userId, botId: crypto.randomUUID(), runId: crypto.randomUUID(), threadId: crypto.randomUUID(),
      owner: crypto.randomUUID(), sessionId: crypto.randomUUID(), generation: 1, computerFence: 1, fence: 1 };
    const revision = { userId: scope.userId, provider, credentialRevision: 1 };
    await expect(listPersonalGatewayCatalog(revision)).resolves.toEqual({ models: [{ id, name: "[redacted]", efforts: [] }] });
    await expect(listModelGatewayCatalog(provider, "owner_api_key")).resolves.toEqual({ models: [{ id, name: "[redacted]", efforts: [] }] });

    for (const mode of [{ mode: "personal_gateway", revision: 1 }, "owner_api_key"] as const) {
      const gateway = await openModelGateway(provider, mode, run, signal);
      expect(gateway.piBackend).toBe("backend" in row ? row.backend : undefined);
      const reply = await gateway.forward({ method: "POST", path: route, body: Buffer.from("{}"), signal,
        headers: { "x-api-key": cliKey, "x-goog-api-key": cliKey } });
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({ text: "[redacted]" });
      expect(reply.headers.has("x-upstream-echo")).toBe(false);
      expect(reply.headers.has("x-codex-primary-echo")).toBe(false);
    }
    expect(authorizeCatalog).toHaveBeenCalledWith(expect.objectContaining(revision));
    authorizeCatalog.mockResolvedValue(false);
    await expect(listPersonalGatewayCatalog(revision)).resolves.toBeUndefined();
    if (provider === "pi") {
      await expect(openModelGateway(provider, { mode: "personal_gateway", revision: 1 }, run, signal))
        .rejects.toThrow("Provider credential is unavailable");
    }
    expect(seen).toEqual([base + "/models", base + "/models", base + "/models", inferenceUrl, inferenceUrl]);
    expect(refresh).not.toHaveBeenCalled();
    expect(logs.output()).not.toContain(key);
  } finally {
    vi.unstubAllEnvs();
    logs.restore();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});

test("Pi rejects unsupported named keys without contacting an upstream or writing a credential", async () => {
  const upstream = vi.fn<typeof fetch>();
  const { execute, store } = fixture(upstream);
  const flow = await start(execute, "pi");
  const answer = encryptCredential(flow, "GEMINI_API_KEY=fixture-pi-key");
  expect(await execute({ ...scope, provider: "pi", action: "answer", flowId: flow.id, answer }))
    .toMatchObject({ status: 200, payload: { state: "needs_reconnect" } });
  expect(upstream).not.toHaveBeenCalled();
  expect(store.replace).not.toHaveBeenCalled();
});
