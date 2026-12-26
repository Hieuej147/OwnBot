import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { MODEL_CAPABILITY_TTL_MS, modelCapability, modelGatewayServiceToken, verifyModelCapability } from "@ownbot/runner/executor/model-gateway.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { ownerCredentials } from "./credentials.ts";
import { createModelGateway, inferenceHeaders, upstreamRoute } from "./gateway.ts";

test("admission and inference are logged with ids and outcomes, never credentials or bodies", async () => {
  const revision = crypto.randomUUID();
  const credentials = {
    discover: async () => ({ mode: "owner_api_key" as const, revision }),
    access: async () => ({ mode: "owner_api_key" as const, access: "fixture-owner-secret-value", revision }),
  } as unknown as Parameters<typeof createModelGateway>[0]["credentials"];
  const server = createModelGateway({
    key: signingKey, deployment: "local", credentials, authorize: async () => true,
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
    const ids = { provider: "claude", mode: "owner_api_key", runId: scope.runId, botId: scope.botId };
    expect(logs.events).toEqual([
      { event: "model_gateway.admission", ...ids, outcome: "allowed" },
      { event: "model_gateway.inference", ...ids, probe: false, outcome: "completed", status: 200, durationMs: expect.any(Number) },
    ]);
    expect(logs.output()).not.toMatch(/fixture-owner-secret|fixture prompt text|fixture reply/);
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

const signingKey = "model-gateway-fixture-key".repeat(2);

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
