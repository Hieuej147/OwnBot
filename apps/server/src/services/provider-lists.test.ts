import { GatewayApiKeyProviderSchema, ProviderSettingsSchema, WorkspaceProvidersSchema } from "@ownbot/contracts";
import type { Db } from "@ownbot/db";
import type { SandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { afterEach, expect, test, vi } from "vitest";
import { createApp } from "../app.ts";
import type { AppAuth } from "../auth/app-auth.ts";
import { testLimitStore } from "./limit-store.test-helper.ts";

const actors = vi.hoisted(() => ({
  owner: "10000000-0000-4000-8000-000000000001",
  member: "10000000-0000-4000-8000-000000000002",
}));
const canConnect = { state: "not_connected", canConnect: true };

vi.mock("@ownbot/runner/env.ts", async (load) => {
  const actual = await load<typeof import("@ownbot/runner/env.ts")>();
  return { ...actual, env: { ...actual.env, sandbox: { ...actual.env.sandbox, provider: "kubernetes" } } };
});

vi.mock("@ownbot/db", async (load) => ({
  ...await load<typeof import("@ownbot/db")>(),
  getHostOwnerId: async () => actors.owner,
  getUserRole: async (_db: unknown, id: string) => id === actors.owner ? "owner" : "member",
  // The request actor and its host owner come from one browser-session lookup (app-auth.ts).
  getBrowserSessionAccess: async (_db: unknown, id: string) => ({ role: id === actors.owner ? "owner" : "member", hostOwnerId: actors.owner }),
  getPersonalGatewaySelection: async () => undefined,
  getProviderAccount: async () => undefined,
  getOwnerProviderGrant: async () => undefined,
  hasMemberProvider: async () => false,
  listSharedProviderUsage: async () => [],
  listOwnerProviderUsage: async () => [],
  listProviderNativeToolModes: async () => ({}),
  listProviderAccounts: async () => [],
}));

// The API's own Kubernetes sign-in routes, on a cluster where no provider runtime offers in-app sign-in.
vi.mock("@ownbot/adapters", async (load) => {
  const actual = await load<typeof import("@ownbot/adapters")>();
  return {
    ...actual,
    createKubernetesProviderSignIn: () => actual.createKubernetesProviderSignIn(
      { providers: {} } as unknown as Parameters<typeof actual.createKubernetesProviderSignIn>[0], undefined, { sweepEveryMs: 0 }),
  };
});

vi.mock("@ownbot/runner/executor/model-gateway.ts", async (load) => ({
  ...await load<typeof import("@ownbot/runner/executor/model-gateway.ts")>(),
  sendGatewaySignIn: async () => Response.json(Object.fromEntries(
    GatewayApiKeyProviderSchema.options.map((id) => [id, canConnect]),
  )),
}));

afterEach(() => vi.unstubAllEnvs());

test("Kubernetes workspace lists offer gateway sign-in to the owner and members", async () => {
  const app = kubernetesApp();
  for (const user of Object.values(actors)) {
    const reply = await app.request("/api/me/providers", { headers: { cookie: user } });
    expect(reply.status).toBe(200);
    checkGatewayRows(WorkspaceProvidersSchema.parse(await reply.json()).providers);
  }
});

test("the Kubernetes Host providers list offers gateway sign-in to the owner", async () => {
  const app = kubernetesApp();
  const reply = await app.request("/api/provider-settings", { headers: { cookie: actors.owner } });
  expect(reply.status).toBe(200);
  checkGatewayRows(ProviderSettingsSchema.parse(await reply.json()).providers);
});

function kubernetesApp() {
  vi.stubEnv("MODEL_GATEWAY_ENABLED", "true");
  const origin = "https://ownbot.example.test";
  const auth = {
    mode: "providers", trustedOrigins: [origin], settings: { baseUrl: origin, initialAdminEmails: [] },
    auth: { api: { getSession: async ({ headers }: { headers: Headers }) => {
      const id = headers.get("cookie");
      return id ? { user: { id, email: "user@example.test" }, session: { id: "session-" + id } } : null;
    } } },
  } as unknown as AppAuth;
  return createApp({ db: {} as Db, auth, sandbox: {} as SandboxLifecycle, limitStore: testLimitStore() });
}

function checkGatewayRows(providers: WorkspaceProviders["providers"] | HostProviders["providers"]) {
  for (const id of GatewayApiKeyProviderSchema.options) {
    const row = providers.find((row) => row.id === id);
    expect(row?.gatewaySignIn).toEqual(canConnect);
    expect(row).not.toHaveProperty("signInUnavailableReason");
  }
  expect(providers.find(({ id }) => id === "cursor")?.signInUnavailableReason).toBe("kubernetes_cli_signin_unavailable");
}

type WorkspaceProviders = ReturnType<typeof WorkspaceProvidersSchema.parse>;
type HostProviders = ReturnType<typeof ProviderSettingsSchema.parse>;
