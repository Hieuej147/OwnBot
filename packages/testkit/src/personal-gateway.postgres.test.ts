import { createCipheriv, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { GatewaySignInFlowSchema, gatewaySignInAnswerContext, KIMI_GATEWAY_MODEL, MISTRAL_GATEWAY_MODEL, PROVIDER_RUN_ERROR_MESSAGES, WorkspaceProvidersSchema } from "@ownbot/contracts";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import {
  authorizeOwnerProviderProbe, authorizeOwnerProviderRun, authorizePersonalGatewayAccount, botComputers, botComputerSessions,
  changeOwnerProviderGrant, claimRunLease, createBot, createThread, hostBotGrants,
  getThreadForUser, listOwnerProviderUsage, listSharedProviderUsage, loadExecutionIntent, loadRunEventsThrough, pinPersonalGatewayIntent, providerAccounts, revokeUserAccess, updateHostMemberProvider, users,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { admitRun } from "@ownbot/runner/executor/admit-run.ts";
import { openModelGateway } from "@ownbot/runner/executor/model-gateway.ts";
import { startClaimedRun } from "@ownbot/runner/executor/run-executor.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { resolveProviderAccess } from "@ownbot/runner/executor/provider-access.ts";
import { expect, test, vi } from "vitest";
import { createAccountStore } from "../../../apps/model-gateway/src/account-store.ts";
import { ownerCredentials, personalCredentials } from "../../../apps/model-gateway/src/credentials.ts";
import { createModelGateway } from "../../../apps/model-gateway/src/gateway.ts";
import { createGatewaySignIn } from "../../../apps/model-gateway/src/gateway-sign-in.ts";
import { asUser, createAgentHarness, signInAs } from "./harness.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1").each([
  { provider: "claude", upstream: "https://api.anthropic.com/v1/messages", path: "/v1/messages", catalogModel: undefined },
  { provider: "kimi", upstream: "https://api.kimi.com/coding/v1/chat/completions", path: "/v1/chat/completions", catalogModel: KIMI_GATEWAY_MODEL },
  { provider: "mistral", upstream: "https://api.mistral.ai/v1/chat/completions", path: "/v1/chat/completions", catalogModel: MISTRAL_GATEWAY_MODEL },
] as const)("$provider personal relay uses the actor's credential and enforces the pinned revision through revocation", async ({
  provider, upstream, path, catalogModel,
}) => {
  const deployment = "personal-relay";
  const key = "personal-relay-fixture-key".repeat(2);
  const directory = await mkdtemp(join(tmpdir(), "ownbot-personal-relay-"));
  const socket = join(directory, "relay.sock");
  vi.stubEnv("MODEL_GATEWAY_ENABLED", "true");
  vi.stubEnv("MODEL_GATEWAY_KEY", key);
  vi.stubEnv("MODEL_GATEWAY_SOCKET", socket);
  vi.stubEnv("MODEL_GATEWAY_URL", "");
  vi.stubEnv("SANDBOX_DEPLOYMENT", deployment);
  const scratch = await createScratchDatabase();
  const { db } = scratch.handle;
  const harness = createAgentHarness({ database: scratch.handle });
  const store = createAccountStore(db, { key, deployment }, {
    MODEL_GATEWAY_ACCOUNT_STORE_DIR: join(directory, "accounts"),
    MODEL_GATEWAY_ACCOUNT_STORE_KEY: Buffer.alloc(32, 47).toString("base64"),
  })!;
  const credentials = ownerCredentials({ [provider]: directory }, (_provider, refresh) => refresh());
  const discover = vi.spyOn(credentials, "discover");
  const received: string[] = [];
  const ownerToken = { access: "fixture-personal-fred", refresh: "fixture-refresh-fred" };
  const alex = { access: "fixture-personal-alex", refresh: "fixture-refresh-alex" };
  const blair = { access: "fixture-personal-blair", refresh: "fixture-refresh-blair" };
  const upstreamCancelled = Promise.withResolvers<void>();
  let streaming = false;
  const frame = (text: string) => new TextEncoder().encode(`data: ${JSON.stringify({ text })}\n\n`);
  const server = createModelGateway({
    key, deployment, credentials, accountSignIn: createGatewaySignIn(store, {
      fetchUpstream: async (url, init) => {
        if (provider === "mistral" && String(url) === "https://api.mistral.ai/v1/models") {
          expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${blair.access}`);
          return Response.json({ data: [{ id: catalogModel }] });
        }
        expect(String(url)).toBe("https://auth.openai.com/api/accounts/deviceauth/usercode");
        return Response.json({ device_auth_id: "fixture-private-device-id", user_code: "FIXTURE-123", interval: "5" });
      },
    }),
    authorize: (claims, admit) => authorizeOwnerProviderRun(db, claims, admit),
    authorizeProbe: (claims) => authorizeOwnerProviderProbe(db, claims),
    personal: { credentials: personalCredentials(store), authorizeCatalog: (claims) => authorizePersonalGatewayAccount(db, claims) },
    fetchUpstream: async (url, init) => {
      const credential = new Headers(init?.headers).get("authorization")!;
      // A member's Kimi or Mistral catalog is read upstream with that member's own sign-in.
      if (catalogModel && String(url) === upstream.replace("/chat/completions", "/models")) {
        expect(credential).toBe(`Bearer ${blair.access}`);
        expect(init?.redirect).toBe("error");
        return Response.json({ data: [
          { id: catalogModel, capabilities: { completion_chat: true, function_calling: true } },
          { id: "fixture-member-model", capabilities: { completion_chat: true, function_calling: true } },
          { id: "fixture-embedding-model", capabilities: { completion_chat: false, function_calling: false } },
        ] });
      }
      received.push(credential);
      expect(init?.redirect).toBe("error");
      if (String(url).includes("/codex/models")) {
        expect(new URL(String(url)).origin).toBe("https://chatgpt.com");
        return Response.json({ models: [{ slug: "fixture-codex-model", name: "Fixture Codex" }] });
      }
      expect(String(url)).toBe(upstream);
      if (provider === "kimi") expect(new Headers(init?.headers).get("x-msh-device-id")).toBe("a".repeat(32));
      const body = init?.body instanceof Uint8Array ? Buffer.from(init.body).toString() : String(init?.body);
      if (body.includes("upstream-failure")) return new Response(null, { status: 401 });
      if (streaming) throw new Error("Unexpected repeat upstream call");
      if (credential === `Bearer ${alex.access}`) {
        return new Response(new ReadableStream({
          start(controller) {
            streaming = true;
            controller.enqueue(frame("before revoke"));
            init?.signal?.addEventListener("abort", () => {
              upstreamCancelled.resolve();
              try { controller.error(new Error("Upstream cancelled")); } catch { /* Stream already closed. */ }
            }, { once: true });
          },
        }), { headers: { "content-type": "text/event-stream" } });
      }
      return new Response(frame("personal reply"), { headers: {
        "content-type": "text/event-stream", "anthropic-ratelimit-unified-5h-utilization": "0.37", "x-codex-primary-used-percent": "37",
      } });
    },
  });
  try {
    await migrate(db, { migrationsFolder });
    const people = await db.insert(users).values(["fred", "alex", "blair"].map((name) => ({ email: name + "@example.test" })))
      .returning({ id: users.id });
    const [owner, a, b] = people.map(({ id }) => id) as [string, string, string];
    await signInAs(db, owner, "owner");
    await signInAs(db, a, "member");
    await signInAs(db, b, "member");
    const ownerMode = provider === "claude" ? "owner_subscription" : "owner_api_key";
    const ownerBot = await createBot(db, { userId: owner, name: "Shared fixture", provider });
    const privateBot = await createBot(db, { userId: a, name: "Private fixture", provider, memberPrivate: true });
    await db.insert(hostBotGrants).values({ userId: b, botId: ownerBot.id, level: "chat" });
    if (provider === "claude") {
      expect(await updateHostMemberProvider(db, { actorId: owner, provider, allow: true, termsAccepted: true })).toBe("changed");
    }
    for (const userId of [a, b]) {
      expect(await changeOwnerProviderGrant(db, owner, userId, provider, {
        mode: ownerMode, termsVersion: 1, dailyRunLimit: 1,
      })).toBe("ok");
    }
    await db.insert(providerAccounts).values({
      userId: a, provider, state: "ready", homeRef: crypto.randomUUID(), homeGeneration: 1, revision: 1,
    });
    const queue = async (userId: string, bot: typeof ownerBot) => {
      const thread = await createThread(db, { userId, botId: bot.id });
      const runId = crypto.randomUUID();
      await admitRun(db, { actorId: userId, bot, thread, runId, userMessages: [] }, { interactive: true });
      return { userId, threadId: thread.id, runId };
    };
    const legacy = await queue(a, privateBot);
    expect((await loadExecutionIntent(db, legacy))?.bot.personalProvider).toMatchObject({ mode: "own_sign_in" });
    expect(await resolveProviderAccess({ db }, b, provider, { botId: ownerBot.id })).toBe(ownerMode);
    expect(await changeOwnerProviderGrant(db, owner, b, provider)).toBe("ok");
    expect(await resolveProviderAccess({ db }, b, provider, { botId: ownerBot.id })).toBe(provider === "claude" ? "shared" : "unavailable");
    expect(await changeOwnerProviderGrant(db, owner, b, provider, {
      mode: ownerMode, termsVersion: 1, dailyRunLimit: 1,
    })).toBe("ok");

    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve));
    for (const [userId, token] of [[owner, ownerToken], [a, alex], [b, blair]] as const) {
      if (provider === "mistral" && userId === b) {
        const path = "/api/me/providers/mistral/gateway/login";
        const started = await harness.app.request(path, { method: "POST", headers: asUser(b) });
        expect(started.status).toBe(200);
        const flow = GatewaySignInFlowSchema.parse(await started.json());
        if (flow.challenge?.kind !== "mistral_api_key" || !flow.nonce) throw new Error("Mistral challenge missing");
        const key = randomBytes(32);
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(gatewaySignInAnswerContext(flow.id, flow.nonce));
        const publicKey = createPublicKey({ key: Buffer.from(flow.challenge.publicKey, "base64"), format: "der", type: "spki" });
        const body = JSON.stringify({
          nonce: flow.nonce, iv: iv.toString("base64"),
          wrappedKey: publicEncrypt({ key: publicKey, oaepHash: "sha256" }, key).toString("base64"),
          ciphertext: Buffer.concat([cipher.update(token.access), cipher.final(), cipher.getAuthTag()]).toString("base64"),
        });
        const answer = { method: "POST", headers: { ...asUser(b), "content-type": "application/json" }, body };
        const connected = await harness.app.request(`${path}/${flow.id}/answer`, answer);
        expect(connected.status).toBe(200);
        expect(await connected.json()).toMatchObject({ state: "ready" });
        const replay = await harness.app.request(`${path}/${flow.id}/answer`, answer);
        expect(replay.status).toBe(404);
        expect(await replay.json()).toEqual({ error: "not_found" });
        continue;
      }
      const expiresAt = Date.now() + 3_600_000;
      const credential = provider === "mistral" ? token.access : JSON.stringify(provider === "kimi"
        ? { access_token: token.access, refresh_token: token.refresh, expires_at: expiresAt / 1000, device_id: "a".repeat(32) }
        : { claudeAiOauth: { accessToken: token.access, refreshToken: token.refresh, expiresAt } });
      expect(await store.replace({ userId, provider }, 0, Buffer.from(credential))).toEqual({ generation: 1, revision: 1 });
    }
    const codexAccess = 'fixture.' + Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString("base64url") + '.fixture';
    await store.replace({ userId: b, provider: "codex" }, 0, Buffer.from(JSON.stringify({
      tokens: { access_token: codexAccess, refresh_token: "fixture-codex-refresh", account_id: "fixture-codex-account" },
    })));
    await writeFile(join(directory, ".ownbot-api-key"), "fixture-shared-key", { mode: 0o600 });
    await writeFile(join(directory, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: "fixture-host-oauth", refreshToken: "fixture-host-refresh", expiresAt: Date.now() + 3_600_000 },
    }), { mode: 0o600 });

    async function start(userId: string, bot: typeof ownerBot, queued?: typeof legacy) {
      const scope = queued ?? await queue(userId, bot);
      const lease = await claimRunLease(db, { ...scope, owner: crypto.randomUUID(), durationMs: 60_000, maxInteractive: 10 });
      if (!lease || typeof lease === "string") throw new Error("Run claim failed");
      const intent = (await loadExecutionIntent(db, scope))!;
      if (queued) await pinPersonalGatewayIntent(db, lease, intent, deployment);
      expect((await loadExecutionIntent(db, scope))?.bot.personalProvider).toEqual({ mode: "personal_gateway", deployment, revision: 1 });
      const generation = 1;
      const sessionId = crypto.randomUUID();
      await db.insert(botComputers).values({ userId, botId: bot.id, generation, fence: 1, state: "running", providerKind: "fake" });
      await db.insert(botComputerSessions).values({
        id: sessionId, userId, botId: bot.id, generation, fence: 1, runId: lease.runId,
        lane: "interactive", leaseUntil: new Date(Date.now() + 60_000), createdAt: new Date(),
      });
      return { ...lease, botId: bot.id, generation, computerFence: 1, sessionId };
    }
    const ownerRun = await start(owner, ownerBot);
    const aRun = await start(a, privateBot, legacy);
    const bRun = await start(b, ownerBot);
    const login = "/api/me/providers/codex/gateway/login";
    const started = await harness.app.request(login, { method: "POST", headers: asUser(a) });
    expect(started.status).toBe(200);
    expect(started.headers.get("cache-control")).toContain("no-store");
    const flow = GatewaySignInFlowSchema.parse(await started.json());
    expect(flow).toMatchObject({ state: "connecting", challenge: { code: "FIXTURE-123" } });
    const listing = await harness.app.request("/api/me/providers", { headers: asUser(a) });
    expect(WorkspaceProvidersSchema.parse(await listing.json()).providers.find(({ id }) => id === "codex"))
      .toMatchObject({ gatewaySignIn: { state: "connecting", canConnect: true } });

    for (const [id, actor] of [["invalid-flow-id", a], [crypto.randomUUID(), a], [flow.id, b], [flow.id, owner]] as const) {
      const reply = await harness.app.request(`${login}/${id}/poll`, { method: "POST", headers: asUser(actor) });
      expect(reply.status).toBe(404);
      expect(reply.headers.get("cache-control")).toContain("no-store");
      expect(await reply.json()).toEqual({ error: "not_found" });
    }
    const restartedApi = createAgentHarness({ database: scratch.handle });
    try {
      const lost = await restartedApi.app.request(`${login}/${flow.id}/poll`, { method: "POST", headers: asUser(a) });
      expect(lost.status).toBe(404);
      expect(await lost.json()).toEqual({ error: "not_found" });
      const replacement = await restartedApi.app.request(login, { method: "POST", headers: asUser(a) });
      const nextFlow = GatewaySignInFlowSchema.parse(await replacement.json());
      expect(nextFlow.id).not.toBe(flow.id);
      const cancelled = await restartedApi.app.request(`${login}/${nextFlow.id}/cancel`, { method: "POST", headers: asUser(a) });
      expect(cancelled.status).toBe(204);
    } finally {
      await restartedApi.close();
    }

    const signal = AbortSignal.timeout(15_000);
    const mode = { mode: "personal_gateway", revision: 1 } as const;
    const open = (scope: typeof aRun, selection: Parameters<typeof openModelGateway>[1] = mode, probe = false) =>
      openModelGateway(provider, selection, scope, signal, probe);
    const infer = async (scope: typeof aRun, message = "fixture", probe = false) => (await open(scope, mode, probe)).forward({
      method: "POST", path, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ message })), signal,
    });

    const reply = await infer(ownerRun);
    // The worker keeps the plan usage headers the CLI reads for its limit windows.
    expect([reply.headers.get("anthropic-ratelimit-unified-5h-utilization"), reply.headers.get("x-codex-primary-used-percent")]).toEqual(["0.37", "37"]);
    expect(await reply.text()).toContain("personal reply");
    expect(await (await infer(bRun)).text()).toContain("personal reply");
    await expect(open({ ...aRun, userId: b })).rejects.toThrow("Provider access or quota is unavailable");
    await expect(open(aRun, { ...mode, revision: 2 })).rejects.toThrow("Provider access or quota is unavailable");
    expect(discover).not.toHaveBeenCalled();
    await expect(open(aRun, ownerMode)).rejects.toThrow("Provider access or quota is unavailable");
    await expect(open(aRun, "shared")).rejects.toThrow(provider === "claude"
      ? "Provider access or quota is unavailable" : "Provider credential is unavailable");
    discover.mockClear();

    const failed = await infer(bRun, "upstream-failure");
    expect(failed.status).toBe(401);
    await failed.body?.cancel();
    expect(discover).not.toHaveBeenCalled();
    expect(await listOwnerProviderUsage(db, b)).toEqual([expect.objectContaining({ dailyRuns: 0 })]);
    expect(await listSharedProviderUsage(db, b, true)).toEqual(provider === "claude"
      ? [expect.objectContaining({ dailyRuns: 0 })] : []);
    if (catalogModel) {
      const catalog = await harness.app.request(`/api/me/providers/${provider}/models`, { headers: asUser(b) });
      expect(catalog.status).toBe(200);
      // Kimi lists every row it serves; Mistral drops the embedding model.
      expect((await catalog.json()).models.map(({ id }: { id: string }) => id)).toEqual(provider === "kimi"
        ? [catalogModel, "fixture-member-model", "fixture-embedding-model"] : [catalogModel, "fixture-member-model"]);
    }

    const catalog = await harness.app.request("/api/me/providers/codex/models", { headers: asUser(b) });
    expect(await catalog.json()).toEqual({ models: [{ id: "fixture-codex-model", name: "Fixture Codex", efforts: [] }] });
    const deniedCatalog = await harness.app.request("/api/me/providers/codex/models", { headers: asUser(owner) });
    expect(deniedCatalog.status).toBe(404);
    await db.update(botComputerSessions).set({ lane: "background" }).where(eq(botComputerSessions.id, bRun.sessionId));
    expect(await (await infer(bRun, "probe", true)).text()).toContain("personal reply");
    const deniedProbe = await infer({ ...bRun, threadId: aRun.threadId }, "probe", true);
    expect(deniedProbe.status).toBe(403);
    await deniedProbe.body?.cancel();

    const stale = await open(bRun);
    expect(await store.replace({ userId: b, provider }, 1, Buffer.from("fixture-blair-reconnected"))).toEqual({ generation: 2, revision: 2 });
    const deniedStale = await stale.forward({ method: "POST", path, headers: {}, body: Buffer.from("{}"), signal });
    expect(deniedStale.status).toBe(403);
    await deniedStale.body?.cancel();
    const { userId, threadId, runId, owner: leaseOwner, fence } = bRun;
    const lease = { userId, threadId, runId, owner: leaseOwner, fence };
    const runs = new RunRegistry({ db });
    const cliRuntime = vi.fn(() => ({ run: async () => { throw new Error("Unexpected provider fallback"); } }));
    const personalProvider = (await loadExecutionIntent(db, lease))?.bot.personalProvider;
    const thread = (await getThreadForUser(db, lease))!;
    await startClaimedRun({ db, runs, lease, cliRuntime }, {
      actorId: b, thread, runId, bot: ownerBot, personalProvider, admitted: true, userMessages: [],
    });
    await runs.drain();
    expect(cliRuntime).not.toHaveBeenCalled();
    expect(await loadRunEventsThrough(db, { ...lease, maxSeq: Number.MAX_SAFE_INTEGER })).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "RUN_ERROR", payload: expect.objectContaining({ message: PROVIDER_RUN_ERROR_MESSAGES.botProviderUnavailable }) }),
    ]));

    if (provider === "kimi") {
      await expect(store.refresh({ userId: b, provider }, 2, async () => {
        throw new Error("Fixture refresh rejected");
      })).rejects.toThrow("gateway_account_provider_refresh_failed");
      expect(await store.metadata({ userId: b, provider })).toMatchObject({ status: "needs_reconnect" });
      await expect(queue(b, ownerBot)).rejects.toMatchObject({ reason: "provider_unavailable" });
      const unavailable = await harness.app.request("/api/me/providers/kimi/models", { headers: asUser(b) });
      expect(unavailable.status).toBe(503);
    }
    expect(await revokeUserAccess(db, { userId: b, revokedBy: owner })).toBe(true);
    expect(await store.read({ userId: b, provider })).toBeUndefined();

    const active = await infer(aRun);
    const reader = active.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("before revoke");
    const disconnected = await harness.app.request(`/api/me/providers/${provider}/gateway/disconnect`, {
      method: "POST", headers: asUser(a),
    });
    expect(disconnected.status).toBe(204);
    expect(disconnected.headers.get("cache-control")).toContain("no-store");
    expect(await store.metadata({ userId: a, provider })).toEqual({ generation: 2, status: "needs_reconnect" });
    expect(await store.read({ userId: a, provider })).toBeUndefined();
    await expect(reader.read()).rejects.toThrow();
    // The upstream stays idle until the gateway's in-flight authorization check aborts it.
    await Promise.race([upstreamCancelled.promise, new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })]);
    await expect(open(aRun)).rejects.toThrow("Provider access or quota is unavailable");
    expect(received).toEqual([
      `Bearer ${ownerToken.access}`, `Bearer ${blair.access}`, `Bearer ${blair.access}`, `Bearer ${codexAccess}`,
      `Bearer ${blair.access}`, `Bearer ${alex.access}`,
    ]);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await harness.close();
    await scratch.drop();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}, 60_000);
