import { fork } from "node:child_process";
import { createCipheriv, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GatewaySignInFlowSchema, gatewaySignInAnswerContext, type GatewaySignInFlow } from "@ownbot/contracts";
import {
  createDb, readGatewaySignInFlow, saveGatewaySignInFlow, users, withGatewayAccountLease,
  type DatabaseHandle, type GatewaySignInFlowData,
} from "@ownbot/db";
import { createScratchDatabase, migrateScratchDatabase, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createAccountStore } from "./account-store.ts";
import { personalCredentials } from "./credentials.ts";
import { createGatewaySignIn } from "./gateway-sign-in.ts";

const settings = { deployment: "fixture", key: "fixture-relay-key".repeat(3) };
const session = "a".repeat(64);

function encryptToken(flow: GatewaySignInFlow, token: string) {
  if (flow.challenge?.kind !== "claude_setup_token") throw new Error("Expected a Claude challenge");
  const nonce = "f".repeat(64);
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(gatewaySignInAnswerContext(flow.id, nonce));
  const publicKey = createPublicKey({ key: Buffer.from(flow.challenge.publicKey, "base64"), format: "der", type: "spki" });
  return {
    nonce, iv: iv.toString("base64"),
    wrappedKey: publicEncrypt({ key: publicKey, oaepHash: "sha256" }, key).toString("base64"),
    ciphertext: Buffer.concat([cipher.update(token), cipher.final(), cipher.getAuthTag()]).toString("base64"),
  };
}

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("gateway sign-in on shared Postgres and storage", () => {
  let scratch: ScratchDatabase;
  let second: DatabaseHandle;
  let source: NodeJS.ProcessEnv;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrateScratchDatabase(scratch);
    second = createDb(scratch.url);
    source = {
      MODEL_GATEWAY_ACCOUNT_STORE_DIR: await mkdtemp(join(tmpdir(), "ownbot-shared-sign-in-")),
      MODEL_GATEWAY_ACCOUNT_STORE_KEY: randomBytes(32).toString("hex"),
    };
  });

  afterAll(async () => {
    await second?.close();
    await scratch?.drop();
    if (source?.MODEL_GATEWAY_ACCOUNT_STORE_DIR) await rm(source.MODEL_GATEWAY_ACCOUNT_STORE_DIR, { recursive: true, force: true });
  });

  async function actor() {
    const userId = crypto.randomUUID();
    await second.db.insert(users).values({ id: userId, email: userId + "@example.com" });
    return { userId, session };
  }

  test("a second gateway polls and refreshes Kimi with the original encrypted account device ID", async () => {
    const scope = { ...await actor(), provider: "kimi" } as const;
    const account = { ...scope, deployment: settings.deployment };
    const a = createAccountStore(scratch.handle.db, settings, source)!;
    const b = createAccountStore(second.db, settings, source)!;
    const deviceCode = "fixture-private-kimi-authorization";
    const refresh = "fixture-private-kimi-refresh";
    let deviceId: string | null = null;
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      const headers = new Headers(init?.headers);
      const form = new URLSearchParams(String(init?.body));
      expect(form.get("client_id")).toBe("17e5f671-d194-4dfb-9706-5516cb48c098");
      if (String(url) === "https://auth.kimi.com/api/oauth/device_authorization") {
        const sent = headers.get("x-msh-device-id");
        if (deviceId) expect(sent).toBe(deviceId);
        deviceId = sent;
        return Response.json({ device_code: deviceCode, user_code: "FIXTURE-KIMI",
          verification_uri_complete: "https://www.kimi.com/code/device?user_code=FIXTURE-KIMI", interval: 2, expires_in: 90 });
      }
      expect(String(url)).toBe("https://auth.kimi.com/api/oauth/token");
      expect(headers.get("x-msh-device-id")).toBe(deviceId);
      if (form.get("grant_type") === "refresh_token") {
        expect(form.get("refresh_token")).toBe(refresh);
        return Response.json({ access_token: "fixture-rotated", refresh_token: "fixture-rotated-refresh", expires_in: 3600 });
      }
      expect(form.get("device_code")).toBe(deviceCode);
      return Response.json({ access_token: "fixture-initial-access", refresh_token: refresh, expires_in: 30 });
    });

    const started = await createGatewaySignIn(a, { fetchUpstream: upstream }).execute({ ...scope, action: "start" });
    if (started.status !== 200) throw new Error("Kimi sign-in did not start");
    const flow = GatewaySignInFlowSchema.parse(started.payload);
    expect(deviceId).toMatch(/^[a-f0-9]{32}$/);
    await withGatewayAccountLease(second.db, account, async (tx) => {
      const row = (await readGatewaySignInFlow(tx, account))!;
      expect(row.deviceSecret).toBeTruthy();
      expect(JSON.stringify(row)).not.toContain(deviceCode);
      expect(JSON.stringify(row)).not.toContain(deviceId!);
      await saveGatewaySignInFlow(tx, account, { ...row, nextPollAt: 0 });
    });
    const gatewayB = createGatewaySignIn(b, { fetchUpstream: upstream });
    expect(await gatewayB.execute({ ...scope, action: "poll", flowId: flow.id })).toMatchObject({ payload: { state: "ready" } });
    expect(await personalCredentials(b, upstream).access(account, 1))
      .toMatchObject({ access: "fixture-rotated", deviceId });
    const stored = await a.read(account);
    expect(stored).toMatchObject({ revision: 1, generation: 2 });
    expect(JSON.parse(stored!.credential.toString())).toMatchObject({
      device_id: deviceId, refresh_token: "fixture-rotated-refresh",
    });
    expect(upstream).toHaveBeenCalledTimes(3);
    await expect(b.refresh(account, 2, async () => { throw new Error("Fixture refresh rejected"); }))
      .rejects.toThrow("gateway_account_provider_refresh_failed");
    expect(await b.read(account)).toBeUndefined();
    expect(await gatewayB.execute({ ...scope, action: "start" })).toMatchObject({ payload: { state: "connecting" } });
    expect(upstream).toHaveBeenCalledTimes(4);
  });

  test("one replica polls and a second resumes after the poller is killed", async () => {
    const scope = { ...await actor(), provider: "codex" } as const;
    const account = { ...scope, deployment: settings.deployment };
    const deviceSecret = "fixture-device-secret";
    const deviceCode = "FIXTURE-CRASH";
    const child = fork(fileURLToPath(new URL("./gateway-sign-in-crash.fixture.ts", import.meta.url)), {
      execArgv: ["--experimental-transform-types", "--disable-warning=ExperimentalWarning"],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const exited = once(child, "exit");
    const receive = () => Promise.race([once(child, "message").then(([message]) => message),
      exited.then(() => { throw new Error("Gateway fixture exited before replying"); })]);
    const jwt = (claims: object) => "fixture." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".fixture";
    const access = jwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
    const idToken = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } });
    const refresh = "fixture-refresh-credential";
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url) === "https://auth.openai.com/oauth/token") {
        return Response.json({ access_token: access, id_token: idToken, refresh_token: refresh });
      }
      expect(String(url)).toBe("https://auth.openai.com/api/accounts/deviceauth/token");
      expect(JSON.parse(String(init?.body))).toEqual({ device_auth_id: deviceSecret, user_code: deviceCode });
      return Response.json({ authorization_code: "fixture-authorization", code_verifier: "fixture-verifier" });
    });
    const storeB = createAccountStore(second.db, settings, source)!;
    const gatewayB = createGatewaySignIn(storeB, { fetchUpstream: upstream });
    const readFlow = () => withGatewayAccountLease(second.db, account, (tx) => readGatewaySignInFlow(tx, account));
    const makeDue = (timing: Partial<GatewaySignInFlowData>) => withGatewayAccountLease(second.db, account, async (tx) => {
      const row = await readGatewaySignInFlow(tx, account);
      if (!row) throw new Error("Missing fixture flow");
      await saveGatewaySignInFlow(tx, account, { ...row, ...timing });
    });
    try {
      const started = receive();
      child.send({ url: scratch.url, settings, source, start: { ...scope, action: "start" } });
      const reply = await started;
      expect(reply.status).toBe(200);
      const flow = GatewaySignInFlowSchema.parse(reply.payload);
      const row = await readFlow();
      expect(row?.deviceSecret).toBeTruthy();
      expect(JSON.stringify(row)).not.toContain(deviceSecret);
      expect(JSON.stringify(row)).not.toContain(deviceCode);
      expect(await gatewayB.execute({ ...scope, action: "status" })).toMatchObject({
        status: 200, payload: { codex: { state: "connecting" } },
      });

      const poll = { ...scope, action: "poll", flowId: flow.id } as const;
      await makeDue({ nextPollAt: 0 });
      const polling = receive();
      child.send(poll);
      expect(await polling).toBe("polling");
      expect(await gatewayB.execute(poll)).toMatchObject({ status: 200, payload: { state: "connecting" } });
      expect(upstream).not.toHaveBeenCalled();
      const leased = await readFlow();
      expect(leased?.leaseId).toBeTruthy();

      child.kill("SIGKILL");
      await exited;
      await makeDue({ leaseUntil: 0 });
      expect(await storeB.replace(scope, leased!.generation, Buffer.from("fixture-stale-credential"), {
        id: flow.id, leaseId: leased!.leaseId!,
      })).toBeUndefined();
      expect(await gatewayB.execute(poll)).toMatchObject({ status: 200, payload: { state: "ready" } });
      expect(upstream).toHaveBeenCalledTimes(2);
      expect(await readFlow()).toMatchObject({ id: flow.id, leaseId: null, deviceSecret: null, status: "ready" });
      expect(JSON.parse((await storeB.read(scope))!.credential.toString())).toMatchObject({
        tokens: { access_token: access, id_token: idToken, refresh_token: refresh },
      });
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
  });

  test("either replica can decrypt a pasted token and a consumed answer stays hidden", async () => {
    const scopeA = { ...await actor(), provider: "claude" } as const;
    const scopeB = { ...await actor(), provider: "claude" } as const;
    const token = "sk-ant-oat01-fixture-setup-token";
    const fetchUpstream = vi.fn<typeof fetch>(async (_url, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
      return Response.json({ input_tokens: 1 });
    });
    const a = createAccountStore(scratch.handle.db, settings, source)!;
    const b = createAccountStore(second.db, settings, source)!;
    const options = { claudeSetupToken: true, fetchUpstream };
    const gatewayA = createGatewaySignIn(a, options);
    const gatewayB = createGatewaySignIn(b, options);
    const replies = await Promise.all([
      gatewayA.execute({ ...scopeA, action: "start" }),
      gatewayB.execute({ ...scopeB, action: "start" }),
    ]);
    const [flowA, flowB] = replies.map((reply) => {
      if (reply.status !== 200) throw new Error("Claude login failed to start");
      return GatewaySignInFlowSchema.parse(reply.payload);
    });
    expect(flowA!.challenge).toEqual(flowB!.challenge);
    const wrongKey = createAccountStore(second.db, settings, {
      ...source, MODEL_GATEWAY_ACCOUNT_STORE_KEY: randomBytes(32).toString("hex"),
    })!;
    await expect(wrongKey.signInKey()).rejects.toThrow("gateway_sign_in_key_failed");
    expect(await gatewayB.execute({ ...scopeA, action: "status" })).toMatchObject({
      status: 200, payload: { claude: { state: "connecting" } },
    });
    const answerA = { ...scopeA, action: "answer", flowId: flowA!.id, answer: encryptToken(flowA!, token) } as const;
    const answerB = { ...scopeB, action: "answer", flowId: flowB!.id, answer: encryptToken(flowB!, token) } as const;
    expect(await gatewayB.execute({ ...answerA, session: "b".repeat(64) })).toEqual({ status: 404 });
    // Open the key from disk with an empty cache, as after a gateway restart.
    const restartedB = createGatewaySignIn(createAccountStore(second.db, settings, source)!, options);
    expect(await restartedB.execute(answerA)).toMatchObject({ status: 200, payload: { state: "ready" } });
    expect(await gatewayA.execute(answerA)).toEqual({ status: 404 });
    expect(await gatewayA.execute(answerB)).toMatchObject({ status: 200, payload: { state: "ready" } });
    expect((await a.read(scopeA))?.credential.toString()).toBe(token);
    expect((await b.read(scopeB))?.credential.toString()).toBe(token);
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
  });
});
