import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { PROVIDER_RUN_ERROR_MESSAGES, type ProviderUsageQuotaReached } from "@ownbot/contracts";
import { ProviderUsageQuotaError } from "@ownbot/db";
import { MODEL_CAPABILITY_TTL_MS, modelCapability, modelGatewayServiceToken, verifyModelCapability } from "@ownbot/runner/executor/model-gateway.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { ownerCredentials } from "./credentials.ts";
import { createModelGateway, inferenceHeaders, upstreamRoute } from "./gateway.ts";

test("admission and inference are logged with ids and outcomes, never credentials or bodies", async () => {
  const revision = crypto.randomUUID();
  let canReadCredential = true;
  let authorized = true;
  let quota: ProviderUsageQuotaReached | undefined;
  const credentials = {
    discover: async () => ({ mode: "owner_api_key" as const, revision }),
    access: async () => canReadCredential ? { mode: "owner_api_key" as const, access: "fixture-owner-secret-value", revision } : undefined,
  } as unknown as Parameters<typeof createModelGateway>[0]["credentials"];
  const server = createModelGateway({
    key: signingKey, deployment: "local", credentials, authorize: async () => {
      if (quota) throw new ProviderUsageQuotaError(quota);
      return authorized;
    },
    fetchUpstream: async () => new Response('data: {"text":"fixture reply"}\n\n', { headers: { "content-type": "text/event-stream" } }),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const logs = captureLogs();
  try {
    const { port } = server.address() as import("node:net").AddressInfo;
    const scope = {
      userId: crypto.randomUUID(), botId: crypto.randomUUID(), threadId: crypto.randomUUID(), runId: crypto.randomUUID(),
      owner: crypto.randomUUID(), sessionId: crypto.randomUUID(), fence: 1, computerFence: 1, credentialRevision: revision, generation: 1,
      provider: "claude", mode: "owner_api_key", deployment: "local",
    } as const;
    const call = (path: string, action: "admit" | "inference", body?: string) => fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${modelCapability(signingKey, { ...scope, action })}` }, ...(body ? { body } : {}),
    });
    expect((await call("/admit", "admit")).status).toBe(204);
    const reply = await call("/inference/v1/messages?beta=true", "inference", JSON.stringify({ prompt: "fixture prompt text" }));
    expect(await reply.text()).toContain("fixture reply");
    await new Promise((resolve) => setImmediate(resolve));
    canReadCredential = false;
    const deniedCredential = await call("/inference/v1/messages?beta=true", "inference", "{}");
    authorized = false;
    const deniedRun = await call("/inference/v1/messages?beta=true", "inference", "{}");
    expect(deniedCredential.status).toBe(403);
    expect(await deniedCredential.text()).toBe(await deniedRun.text());
    expect(deniedRun.status).toBe(403);
    const ids = { provider: "claude", mode: "owner_api_key", runId: scope.runId, botId: scope.botId };
    expect(logs.events).toEqual([
      { event: "model_gateway.admission", ...ids, outcome: "allowed" },
      { event: "model_gateway.inference", ...ids, probe: false, outcome: "completed", status: 200, durationMs: expect.any(Number) },
      { event: "model_gateway.inference", ...ids, probe: false, outcome: "refused", refusal: "credential_unavailable", status: 403, durationMs: expect.any(Number) },
      { event: "model_gateway.inference", ...ids, probe: false, outcome: "refused", refusal: "run_access_lost", status: 403, durationMs: expect.any(Number) },
    ]);
    expect(logs.output()).not.toMatch(/fixture-owner-secret|fixture prompt text|fixture reply/);
    for (const limit of ["dailyTokenLimit", "dailyCostLimitUsd"] as const) {
      quota = limit;
      const refused = await call("/admit", "admit");
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({
        type: "error", error: { type: "authentication_error", message: PROVIDER_RUN_ERROR_MESSAGES[limit] },
      });
    }
  } finally {
    logs.restore();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a Codex stream the ChatGPT backend sends without a content-type reaches the CLI as an event stream", async () => {
  const revision = crypto.randomUUID();
  const credentials = {
    discover: async () => ({ mode: "owner_subscription" as const, revision }),
    access: async () => ({ mode: "owner_subscription" as const, access: "fixture-owner-access", revision }),
  } as unknown as Parameters<typeof createModelGateway>[0]["credentials"];
  const server = createModelGateway({
    key: signingKey, deployment: "local", credentials, authorize: async () => true,
    // A byte body carries no content-type, like the live Codex responses stream.
    fetchUpstream: async () => new Response(new TextEncoder().encode('data: {"type":"response.completed"}\n\n')),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as import("node:net").AddressInfo;
    const scope = {
      userId: crypto.randomUUID(), botId: crypto.randomUUID(), threadId: crypto.randomUUID(), runId: crypto.randomUUID(),
      owner: crypto.randomUUID(), sessionId: crypto.randomUUID(), fence: 1, computerFence: 1, credentialRevision: revision, generation: 1,
      provider: "codex", mode: "owner_subscription", deployment: "local", action: "inference",
    } as const;
    const reply = await fetch(`http://127.0.0.1:${port}/inference/backend-api/codex/responses`, {
      method: "POST", headers: { authorization: `Bearer ${modelCapability(signingKey, scope)}` }, body: "{}",
    });
    expect(reply.status).toBe(200);
    expect(reply.headers.get("content-type")).toBe("text/event-stream");
    expect(await reply.text()).toContain("response.completed");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test.each([
  ["codex", "/inference/backend-api/codex/responses", {
    "x-codex-primary-used-percent": "37", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": "1798761600",
    "x-codex-secondary-used-percent": "12", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-at": "1799366400",
  }],
  ["claude", "/inference/v1/messages?beta=true", {
    "anthropic-ratelimit-unified-status": "allowed", "anthropic-ratelimit-unified-5h-utilization": "0.37",
    "anthropic-ratelimit-unified-5h-reset": "1798761600", "anthropic-ratelimit-unified-7d-utilization": "0.12",
    "anthropic-ratelimit-unified-7d-reset": "1799366400",
  }],
] as const)("a %s subscription reply keeps its plan usage headers so the CLI can report both limit windows", async (provider, path, quota) => {
  const revision = crypto.randomUUID();
  const credentials = {
    discover: async () => ({ mode: "owner_subscription" as const, revision }),
    access: async () => ({ mode: "owner_subscription" as const, access: "fixture-owner-access", revision }),
  } as unknown as Parameters<typeof createModelGateway>[0]["credentials"];
  const server = createModelGateway({
    key: signingKey, deployment: "local", credentials, authorize: async () => true,
    fetchUpstream: async () => new Response('data: {"type":"response.completed"}\n\n', { headers: {
      ...quota, "content-type": "text/event-stream", "set-cookie": "session=fixture", "x-request-id": "fixture-request",
      "x-codex-turn-state": "fixture-state", "anthropic-organization-id": "fixture-org",
    } }),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as import("node:net").AddressInfo;
    const scope = {
      userId: crypto.randomUUID(), botId: crypto.randomUUID(), threadId: crypto.randomUUID(), runId: crypto.randomUUID(),
      owner: crypto.randomUUID(), sessionId: crypto.randomUUID(), fence: 1, computerFence: 1, credentialRevision: revision, generation: 1,
      provider, mode: "owner_subscription", deployment: "local", action: "inference",
    } as const;
    const reply = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${modelCapability(signingKey, scope)}` }, body: "{}",
    });
    expect(reply.status).toBe(200);
    for (const [name, value] of Object.entries(quota)) expect(reply.headers.get(name)).toBe(value);
    for (const name of ["set-cookie", "x-request-id", "x-codex-turn-state", "anthropic-organization-id"]) expect(reply.headers.get(name)).toBeNull();
    await reply.text();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

const signingKey = "model-gateway-fixture-key".repeat(2);

test.each(["owner_api_key", "shared"] as const)("%s Copilot BYOK only reaches OpenAI Responses and the model list", (mode) => {
  expect(upstreamRoute("copilot", mode, "POST", "/v1/responses")?.href).toBe("https://api.openai.com/v1/responses");
  expect(upstreamRoute("copilot", mode, "GET", "/v1/models")?.href).toBe("https://api.openai.com/v1/models");
  for (const path of ["/v1/chat/completions", "/v1/responses?stream=true", "/v1/responses?", "/v1/responses/foo", "/api/oauth/token", "//github.com/v1/responses"]) {
    expect(upstreamRoute("copilot", mode, "POST", path)).toBeUndefined();
  }
  expect(upstreamRoute("copilot", mode, "GET", "/v1/responses")).toBeUndefined();
  expect(upstreamRoute("copilot", "owner_subscription", "POST", "/v1/responses")).toBeUndefined();
});

test("Copilot gateway credential discovery only accepts a saved OpenAI key", async () => {
  const home = await mkdtemp(join(tmpdir(), "ownbot-copilot-key-"));
  const path = join(home, ".ownbot-api-key");
  const credentials = ownerCredentials({ copilot: home }, (_provider, refresh) => refresh());
  try {
    await writeFile(path, "fixture-github-token", { mode: 0o600 });
    expect(await credentials.discover("copilot", "auto")).toBeUndefined();
    expect(await credentials.discover("copilot", "shared")).toBeUndefined();
    await writeFile(path, "OPENAI_API_KEY=fixture-openai-key", { mode: 0o600 });
    expect(await credentials.discover("copilot", "auto")).toMatchObject({ mode: "owner_api_key", access: "fixture-openai-key" });
    expect(await credentials.discover("copilot", "shared")).toMatchObject({ mode: "shared", access: "fixture-openai-key" });
    expect(await credentials.discover("copilot", "owner_subscription")).toBeUndefined();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test.each(["owner_api_key", "shared"] as const)("%s Antigravity permits only Gemini inference, streaming and model listing", (mode) => {
  const model = "/v1beta/models/gemini-3.5-flash";
  const origin = "https://generativelanguage.googleapis.com";
  const stream = `${model}:streamGenerateContent`;
  expect(upstreamRoute("antigravity", mode, "POST", `${model}:generateContent`)?.href).toBe(`${origin}${model}:generateContent`);
  expect(upstreamRoute("antigravity", mode, "POST", `${stream}?alt=sse`)?.href).toBe(`${origin}${stream}?alt=sse`);
  expect(upstreamRoute("antigravity", mode, "GET", "/v1beta/models")?.href).toBe(`${origin}/v1beta/models`);
  expect(upstreamRoute("antigravity", mode, "GET", "/v1beta/models?pageSize=1000&pageToken=fixture")?.href).toBe(`${origin}/v1beta/models?pageSize=1000&pageToken=fixture`);
  for (const path of [`${stream}?alt=sse&key=placeholder`, `${stream}?alt=sse&%6bey=placeholder`, `${stream}?alt=sse&alt=sse`,
    `${model}:countTokens`, `${model}:generateContent?alt=sse`, `/v1beta/files:upload`, `/v1beta/models/../${model}:generateContent`]) {
    expect(upstreamRoute("antigravity", mode, "POST", path)).toBeUndefined();
  }
  expect(upstreamRoute("antigravity", mode, "GET", "/v1beta/models?key=placeholder")).toBeUndefined();
  expect(upstreamRoute("antigravity", mode, "POST", "/v1beta/models")).toBeUndefined();
  expect(upstreamRoute("antigravity", "owner_subscription", "GET", "/v1beta/models")).toBeUndefined();
  expect(Object.fromEntries(inferenceHeaders("antigravity", { mode, access: "fixture-host-key" }, {
    authorization: "Bearer fixture-client", "x-goog-api-key": "fixture-placeholder", "x-goog-user-project": "other-project",
  }))).toEqual({ "x-goog-api-key": "fixture-host-key" });
});

test("a capability binds the deployment, run, actor, bot, provider, revision, generation, fence and action", () => {
  const scope = {
    userId: crypto.randomUUID(), botId: crypto.randomUUID(), threadId: crypto.randomUUID(), runId: crypto.randomUUID(),
    owner: crypto.randomUUID(), sessionId: crypto.randomUUID(), fence: 10, computerFence: 3, credentialRevision: crypto.randomUUID(), generation: 2,
    provider: "claude", mode: "owner_subscription", action: "inference", deployment: "local",
  } as const;
  const issued = 10_000;
  const token = modelCapability(signingKey, scope, issued);
  expect(verifyModelCapability(signingKey, token, "local", "inference", issued)).toMatchObject(scope);
  expect(verifyModelCapability(signingKey, token, "elsewhere", "inference", issued)).toBeUndefined();
  expect(verifyModelCapability(signingKey, token, "local", "admit", issued)).toBeUndefined();
  expect(verifyModelCapability(signingKey, token, "local", "inference", issued + MODEL_CAPABILITY_TTL_MS)).toBeUndefined();
  const [, mac] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ ...scope, botId: crypto.randomUUID(), expiresAt: issued + MODEL_CAPABILITY_TTL_MS }));
  expect(verifyModelCapability(signingKey, forged.toString("base64url") + "." + mac, "local", "inference", issued)).toBeUndefined();
});

test("provider headers come from the credential store and routes cannot select another origin", () => {
  const client = {
    authorization: "Bearer fixture-client", "x-api-key": "fixture-client", "chatgpt-account-id": "foreign",
    "proxy-authorization": "fixture-client", host: "example.test", cookie: "fixture", "anthropic-beta": "claude-code-20250219",
  };
  const claude = inferenceHeaders("claude", { mode: "owner_subscription", access: "fixture-owner" }, client);
  expect(Object.fromEntries(claude)).toEqual({
    authorization: "Bearer fixture-owner", "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
  });
  expect(Object.fromEntries(inferenceHeaders("codex", {
    mode: "owner_subscription", access: "fixture-owner", accountId: "fixture-account",
  }, client))).toEqual({ authorization: "Bearer fixture-owner", "chatgpt-account-id": "fixture-account" });
  expect(upstreamRoute("claude", "owner_api_key", "POST", "/v1/messages?beta=true")?.origin).toBe("https://api.anthropic.com");
  expect(upstreamRoute("codex", "owner_subscription", "POST", "/backend-api/codex/responses")?.origin).toBe("https://chatgpt.com");
  expect(upstreamRoute("codex", "owner_api_key", "POST", "/v1/responses")?.origin).toBe("https://api.openai.com");
  expect(upstreamRoute("claude", "owner_api_key", "GET", "/v1/models")).toBeUndefined();
  for (const path of ["//example.test/v1/messages", "/v1/messages/../oauth/token", "/oauth/token", "/v1/messages?url=https://example.test"]) {
    expect(upstreamRoute("claude", "owner_subscription", "POST", path)).toBeUndefined();
  }
});

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

test.each([
  ["kimi", "https://api.kimi.com/coding/v1/chat/completions"],
  ["mistral", "https://api.mistral.ai/v1/chat/completions"],
] as const)("%s owner grants allow only the fixed chat completion route", (provider, upstream) => {
  for (const mode of ["owner_subscription", "owner_api_key"] as const) {
    expect(upstreamRoute(provider, mode, "POST", "/v1/chat/completions")?.href).toBe(upstream);
    for (const path of ["/v1/chat/completions?stream=true", "/v1/chat/completions?", "/v1/files", "/v1/models",
      "/v1/chat/../chat/completions", "//example.test/v1/chat/completions", "/api/oauth/token"]) {
      expect(upstreamRoute(provider, mode, "POST", path)).toBeUndefined();
    }
    expect(upstreamRoute(provider, mode, "GET", "/v1/chat/completions")).toBeUndefined();
    expect(inferenceHeaders(provider, { mode, access: "fixture-host-credential" }, {
      authorization: "Bearer fixture-placeholder", "x-msh-platform": "fixture-member-value",
    }).get("authorization")).toBe("Bearer fixture-host-credential");
  }
  expect(upstreamRoute(provider, "shared", "POST", "/v1/chat/completions")).toBeUndefined();
});

test("Kimi owner and member requests share the refresh lease and persist the rotated token before release", async () => {
  const home = await mkdtemp(join(tmpdir(), "ownbot-kimi-refresh-"));
  const path = join(home, ".kimi/credentials/kimi-code.json");
  const entered = barrier();
  const release = barrier();
  let held = false;
  let leases = 0;
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(held).toBe(true);
    expect(url).toBe("https://auth.kimi.com/api/oauth/token");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("x-msh-device-id")).toBe("fixture-host-device");
    expect(init?.body).toBeInstanceOf(URLSearchParams);
    expect((init?.body as URLSearchParams).get("refresh_token")).toBe("fixture-kimi-refresh-old");
    entered.release();
    await release.promise;
    return Response.json({ access_token: "fixture-kimi-access-new", refresh_token: "fixture-kimi-refresh-new", expires_in: 3600 });
  });
  try {
    await mkdir(join(home, ".kimi/credentials"), { recursive: true });
    await writeFile(path, JSON.stringify({ access_token: "fixture-kimi-access-old", refresh_token: "fixture-kimi-refresh-old", expires_at: 1 }));
    await writeFile(join(home, ".kimi/device_id"), "fixture-host-device");
    const vault = ownerCredentials({ kimi: home }, async (provider, refresh) => {
      expect(provider).toBe("kimi");
      held = true;
      leases++;
      try {
        const result = await refresh();
        expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ refresh_token: "fixture-kimi-refresh-new" });
        return result;
      } finally {
        held = false;
      }
    }, fetcher);
    const owner = await vault.discover("kimi", "auto");
    const member = await vault.discover("kimi", "owner_subscription");
    expect(owner?.revision).toBe(member?.revision);
    const forOwner = vault.access("kimi", "owner_subscription", owner!.revision);
    await Promise.race([entered.promise, forOwner.then(() => { throw new Error("Kimi refresh did not start"); })]);
    const forMember = vault.access("kimi", "owner_subscription", member!.revision);
    release.release();
    for (const result of await Promise.all([forOwner, forMember])) {
      expect(result).toMatchObject({ access: "fixture-kimi-access-new", refresh: "fixture-kimi-refresh-new", revision: owner!.revision });
    }
    expect(leases).toBe(1);
    expect(fetcher).toHaveBeenCalledOnce();
    const restarted = ownerCredentials({ kimi: home }, (_provider, refresh) => refresh(), fetcher);
    expect(await restarted.discover("kimi", "owner_subscription")).toMatchObject({
      access: "fixture-kimi-access-new", refresh: "fixture-kimi-refresh-new",
    });
  } finally {
    release.release();
    await rm(home, { recursive: true, force: true });
  }
});

test("Vibe 3.1.0 browser sign-in and an explicitly saved key have separate credential modes", async () => {
  const home = await mkdtemp(join(tmpdir(), "ownbot-vibe-credentials-"));
  const fetcher = vi.fn<typeof fetch>();
  try {
    await mkdir(join(home, ".vibe"));
    await writeFile(join(home, ".vibe/.env"), 'MISTRAL_API_KEY="fixture-vibe-browser-key"\n');
    await writeFile(join(home, ".ownbot-api-key"), "fixture-vibe-explicit-key");
    const vault = ownerCredentials({ mistral: home }, (_provider, refresh) => refresh(), fetcher);
    const stored = await vault.discover("mistral", "owner_subscription");
    expect(stored?.mode).toBe("owner_subscription");
    expect(await vault.access("mistral", "owner_subscription", stored!.revision)).toMatchObject({ access: "fixture-vibe-browser-key" });
    expect(await vault.discover("mistral", "auto")).toMatchObject({ mode: "owner_api_key", access: "fixture-vibe-explicit-key" });
    expect(await vault.discover("mistral", "shared")).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("concurrent requests share one refresh and retain the credential revision", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ownbot-refresh-test-"));
  const entered = barrier();
  const release = barrier();
  let leases = 0;
  const fetcher = vi.fn<typeof fetch>(async () => {
    entered.release();
    await release.promise;
    return Response.json({ access_token: "fixture-renewed", refresh_token: "fixture-next", expires_in: 3600 });
  });
  try {
    await writeFile(join(directory, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: "fixture-expired", refreshToken: "fixture-refresh", expiresAt: 1 },
    }));
    const vault = ownerCredentials({ claude: directory, codex: directory }, (_provider, refresh) => {
      leases++;
      return refresh();
    }, fetcher);
    const stored = await vault.discover("claude", "owner_subscription");
    expect(stored).toBeDefined();
    const first = vault.access("claude", "owner_subscription", stored!.revision);
    await entered.promise;
    const other = vault.access("claude", "owner_subscription", stored!.revision);
    release.release();
    expect(await Promise.all([first, other])).toEqual([
      expect.objectContaining({ access: "fixture-renewed", revision: stored!.revision }),
      expect.objectContaining({ access: "fixture-renewed", revision: stored!.revision }),
    ]);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(leases).toBe(1);
  } finally {
    release.release();
    await rm(directory, { recursive: true, force: true });
  }
});

test("catalog and credential lookups need the host service token", async () => {
  const discover = vi.fn(async () => ({ mode: "owner_api_key" as const, revision: crypto.randomUUID() }));
  const credentials = { discover, access: vi.fn() } as unknown as Parameters<typeof createModelGateway>[0]["credentials"];
  const server = createModelGateway({ key: signingKey, deployment: "local", credentials, authorize: async () => false });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as import("node:net").AddressInfo;
    const call = (path: string, method: string, token?: string) => fetch(`http://127.0.0.1:${port}${path}`, {
      method, ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    });
    for (const [path, method] of [["/credential/claude/auto", "POST"], ["/catalog/claude", "GET"]] as const) {
      expect((await call(path, method)).status).toBe(401);
      expect((await call(path, method, "forged")).status).toBe(401);
      expect((await call(path, method, modelGatewayServiceToken(signingKey, "elsewhere"))).status).toBe(401);
    }
    expect(discover).not.toHaveBeenCalled();
    const allowed = await call("/credential/claude/auto", "POST", modelGatewayServiceToken(signingKey, "local"));
    expect(allowed.status).toBe(200);
    expect(discover).toHaveBeenCalledOnce();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test.each([
  ["claude", "/v1/messages?beta=true", "https://api.anthropic.com/v1/messages?beta=true"],
  ["codex", "/v1/responses", "https://api.openai.com/v1/responses"],
  ["opencode", "/v1/chat/completions", "https://opencode.ai/inference/go/openai/v1/chat/completions"],
  ["inception", "/v1/chat/completions", "https://api.inceptionlabs.ai/v1/chat/completions"],
  ["deepseek", "/v1/chat/completions", "https://api.deepseek.com/v1/chat/completions"],
  ["openrouter", "/v1/chat/completions", "https://openrouter.ai/api/v1/chat/completions"],
] as const)("shared %s uses its fixed upstream", (provider, path, expected) => {
  expect(upstreamRoute(provider, "shared", "POST", path)?.href).toBe(expected);
  for (const denied of ["//other.example/v1/models", "/v1/../v1/models", "/v1/files", "/v1/models?url=https://other.example"]) {
    expect(upstreamRoute(provider, "shared", "GET", denied)).toBeUndefined();
  }
});

test.each([
  ["opencode", undefined, "/v1/chat/completions", "authorization", "Bearer fixture-team-key"],
  ["codex", undefined, "/v1/responses", "authorization", "Bearer fixture-team-key"],
  ["claude", undefined, "/v1/messages", "x-api-key", "fixture-team-key"],
  ["pi", "anthropic", "/v1/messages", "x-api-key", "fixture-team-key"],
  ["pi", "openai", "/v1/responses", "authorization", "Bearer fixture-team-key"],
  ["inception", undefined, "/v1/chat/completions", "authorization", "Bearer fixture-team-key"],
  ["deepseek", undefined, "/v1/chat/completions", "authorization", "Bearer fixture-team-key"],
  ["openrouter", undefined, "/v1/chat/completions", "authorization", "Bearer fixture-team-key"],
  ["copilot", undefined, "/v1/responses", "authorization", "Bearer fixture-team-key"],
  ["antigravity", undefined, "/v1beta/models/gemini-3.5-flash:streamGenerateContent?alt=sse", "x-goog-api-key", "fixture-team-key"],
] as const)("streams a shared %s %s %s request with host authentication", async (provider, piBackend, path, authHeader, authValue) => {
  const revision = crypto.randomUUID();
  const credential = { mode: "shared", access: "fixture-team-key", revision, piBackend } as const;
  const credentials = {
    discover: async () => credential, access: async () => credential,
  } as unknown as Parameters<typeof createModelGateway>[0]["credentials"];
  const upstream = vi.fn<typeof fetch>(async (_target, init) => {
    const headers = new Headers(init?.headers);
    expect(headers.get(authHeader)).toBe(authValue);
    expect(headers.get("x-fixture-proxy")).toBeNull();
    expect(init?.redirect).toBe("error");
    return new Response('data: {"text":"fixture-team-key"}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
  });
  const server = createModelGateway({ key: signingKey, deployment: "local", credentials, authorize: async () => true, fetchUpstream: upstream });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as import("node:net").AddressInfo;
    const token = modelCapability(signingKey, {
      userId: crypto.randomUUID(), botId: crypto.randomUUID(), threadId: crypto.randomUUID(), runId: crypto.randomUUID(),
      owner: crypto.randomUUID(), sessionId: crypto.randomUUID(), fence: 1, computerFence: 1, credentialRevision: revision,
      generation: 1, provider, mode: "shared", deployment: "local", action: "inference",
    });
    if (provider === "antigravity") {
      const denied = await fetch(`http://127.0.0.1:${port}/inference${path}&key=attacker-placeholder`, {
        method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}",
      });
      expect(denied.status).toBe(404);
      expect(upstream).not.toHaveBeenCalled();
      await denied.body?.cancel();
    }
    const response = await fetch(`http://127.0.0.1:${port}/inference${path}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "x-api-key": "attacker-placeholder",
        "x-goog-api-key": "attacker-placeholder", "x-fixture-proxy": "unexpected" }, body: "{}",
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('data: {"text":"[redacted]"}\n\ndata: [DONE]\n\n');
    expect(upstream).toHaveBeenCalledOnce();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** Serves one catalog request through a gateway whose stored credential is `credential`. */
async function catalogThrough(provider: string, credential: { mode: string; access: string; revision: string },
  fetchUpstream: NonNullable<Parameters<typeof createModelGateway>[0]["fetchUpstream"]>) {
  const credentials = {
    discover: async () => credential, access: async () => credential,
  } as unknown as Parameters<typeof createModelGateway>[0]["credentials"];
  const server = createModelGateway({ key: signingKey, deployment: "local", credentials, authorize: async () => false, fetchUpstream });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as import("node:net").AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/catalog/${provider}/${credential.mode}`, {
      headers: { authorization: `Bearer ${modelGatewayServiceToken(signingKey, "local")}` },
    });
    return { status: response.status, text: await response.text() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test.each([
  // Kimi CLI 1.52.0 lists Kimi Code models at {base}/models with its login token (src/kimi_cli/auth/platforms.py).
  { provider: "kimi", mode: "owner_subscription", upstream: "https://api.kimi.com/coding/v1/models", rows: [
    { id: "kimi-for-coding", display_name: "Kimi for Coding" }, { id: "kimi-for-coding-highspeed" }, { id: "bad\"id" },
  ], models: [{ id: "kimi-for-coding", name: "Kimi for Coding", efforts: [] }, { id: "kimi-for-coding-highspeed", name: "kimi-for-coding-highspeed", efforts: [] }] },
  { provider: "kimi", mode: "owner_api_key", upstream: "https://api.kimi.com/coding/v1/models", rows: [{ id: "kimi-for-coding" }],
    models: [{ id: "kimi-for-coding", name: "kimi-for-coding", efforts: [] }] },
  // https://docs.mistral.ai/api/endpoint/models: capabilities say which rows chat and call tools.
  { provider: "mistral", mode: "owner_api_key", upstream: "https://api.mistral.ai/v1/models", rows: [
    { id: "mistral-medium-latest", name: "mistral-medium-2508", capabilities: { completion_chat: true, function_calling: true } },
    { id: "devstral-latest", capabilities: { completion_chat: true, function_calling: true }, deprecation: "2999-01-01T00:00:00Z" },
    { id: "mistral-embed", capabilities: { completion_chat: false, function_calling: false } },
    { id: "ocr-latest", capabilities: { completion_chat: true, function_calling: false } },
    { id: "open-mistral-7b", capabilities: { completion_chat: true, function_calling: true }, deprecation: "2024-01-01T00:00:00Z" },
    { id: "mistral-medium-3.5", capabilities: { completion_chat: true, function_calling: true } },
  ], models: [
    { id: "mistral-medium-3.5", name: "Mistral Medium 3.5", efforts: [] },
    { id: "mistral-medium-latest", name: "mistral-medium-2508", efforts: [] },
    { id: "devstral-latest", name: "devstral-latest", efforts: [] },
  ] },
  { provider: "mistral", mode: "owner_subscription", upstream: "https://api.mistral.ai/v1/models", rows: [],
    models: [{ id: "mistral-medium-3.5", name: "Mistral Medium 3.5", efforts: [] }] },
  // Copilot's BYOK mode reads the OpenAI key's own models: only text models that the Responses API serves.
  { provider: "copilot", mode: "owner_api_key", upstream: "https://api.openai.com/v1/models", rows: [
    { id: "gpt-5.4-mini" }, { id: "o4-mini" }, { id: "gpt-4o-realtime-preview" }, { id: "gpt-image-1" },
    { id: "text-embedding-3-large" }, { id: "whisper-1" }, { id: "gpt-4o-mini-tts" }, { id: "gpt-3.5-turbo-instruct" },
  ], models: [{ id: "gpt-5.4-mini", name: "gpt-5.4-mini", efforts: [] }, { id: "o4-mini", name: "o4-mini", efforts: [] }] },
])("the $provider $mode catalog lists the upstream's chat models", async ({ provider, mode, upstream, rows, models }) => {
  const credential = { mode, access: "fixture-access-token", revision: crypto.randomUUID() };
  const result = await catalogThrough(provider, credential, async (url, init) => {
    expect(String(url)).toBe(upstream);
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + credential.access);
    return Response.json({ object: "list", data: rows });
  });
  expect(result.status).toBe(200);
  expect(JSON.parse(result.text)).toEqual({ models });
});

test("a Kimi, Mistral or Copilot catalog reports an upstream failure and never repeats the credential", async () => {
  for (const provider of ["kimi", "mistral", "copilot"]) {
    const credential = { mode: "owner_api_key", access: "fixture-secret-" + provider, revision: crypto.randomUUID() };
    expect((await catalogThrough(provider, credential, async () => new Response("down", { status: 503 }))).status).toBe(502);
    const echoed = await catalogThrough(provider, credential, async () => Response.json({ data: [
      { id: provider === "copilot" ? "gpt-5.4" : "fixture-model", display_name: "Key " + credential.access,
        capabilities: { completion_chat: true, function_calling: true } },
    ] }));
    expect(echoed.status).toBe(200);
    expect(echoed.text).not.toContain(credential.access);
    expect(echoed.text).toContain("[redacted]");
  }
});

test("the Inception catalog lists only chat models registered in the computer", async () => {
  const revision = crypto.randomUUID();
  const credential = { mode: "shared", access: "fixture-team-key", revision } as const;
  const credentials = {
    discover: async () => credential, access: async () => credential,
  } as unknown as Parameters<typeof createModelGateway>[0]["credentials"];
  const server = createModelGateway({
    key: signingKey, deployment: "local", credentials, authorize: async () => false,
    fetchUpstream: async (url, init) => {
      // https://docs.inceptionlabs.ai/api-reference/models
      expect(String(url)).toBe("https://api.inceptionlabs.ai/v1/models");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + credential.access);
      return Response.json({ data: [{ id: "mercury-3", name: "Mercury 3" }, { id: "mercury-edit-2" }] });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as import("node:net").AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/catalog/inception/shared`, {
      headers: { authorization: `Bearer ${modelGatewayServiceToken(signingKey, "local")}` },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ models: [{ id: "mercury-3", name: "Mercury 3", efforts: [] }] });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Antigravity lists Gemini generation models with the host key and Gemini model IDs", async () => {
  const home = await mkdtemp(join(tmpdir(), "ownbot-gemini-key-"));
  const marker = "fixture-gemini-key";
  await writeFile(join(home, ".ownbot-api-key"), marker, { mode: 0o600 });
  const server = createModelGateway({
    key: signingKey, deployment: "local", authorize: async () => false,
    credentials: ownerCredentials({ antigravity: home }, (_provider, refresh) => refresh()),
    fetchUpstream: async (url, init) => {
      expect(String(url)).toBe("https://generativelanguage.googleapis.com/v1beta/models");
      expect(new Headers(init?.headers).get("x-goog-api-key")).toBe(marker);
      return Response.json({ models: [
        { name: "models/gemini-3.5-flash", displayName: "Gemini 3.5 Flash", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
      ] });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as import("node:net").AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/catalog/antigravity/owner_api_key`, {
      headers: { authorization: `Bearer ${modelGatewayServiceToken(signingKey, "local")}` },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ models: [{ id: "gemini-3.5-flash", name: "Gemini 3.5 Flash", efforts: [] }] });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});

test("Vibe's built-in alias counts toward the 1000-row catalog limit", async () => {
  const credential = { mode: "owner_api_key", access: "fixture-access-token", revision: crypto.randomUUID() };
  const result = await catalogThrough("mistral", credential, async () => Response.json({
    data: Array.from({ length: 1100 }, (_, index) => ({
      id: "fixture-model-" + index, capabilities: { completion_chat: true, function_calling: true },
    })),
  }));
  expect(result.status).toBe(200);
  const { models } = JSON.parse(result.text);
  expect(models).toHaveLength(1000);
  expect(models[0].id).toBe("mistral-medium-3.5");
});
