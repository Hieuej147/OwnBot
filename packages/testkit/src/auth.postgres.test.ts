import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { AuthConfigResponseSchema, MeResponseSchema } from "@ownbot/contracts";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { DEV_USER_EMAIL, DEV_USER_ID, bots, deleteUsersByIds, ensureSingleUser } from "@ownbot/db";
import { createAppAuth } from "@ownbot/server";
import { type AgentHarness, asUser, createAgentHarness, seededBotId, runBody, seedActor } from "./harness.ts";
import { TEST_ORIGIN } from "./test-auth-env.ts";

/**
 * Public routes work without a session. Protected routes return 401 and ignore user headers.
 * State-changing requests from untrusted origins leave state untouched. Also covers single-user mode.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

describe.skipIf(!enabled)("API authentication (sessions)", () => {
  let harness: AgentHarness;
  let alice: string;
  let bob: string;
  let aliceBot: string;

  beforeAll(async () => {
    harness = createAgentHarness();
    alice = await seedActor(harness.db);
    bob = await seedActor(harness.db);
    aliceBot = await seededBotId(harness.app, alice);
  });

  afterAll(async () => {
    if (!harness) return;
    await deleteUsersByIds(harness.db, [alice, bob]);
    await harness.close();
  });

  const threadId = crypto.randomUUID();
  const routes: Array<{ method: string; path: () => string; body?: () => string }> = [
    { method: "GET", path: () => "/api/me" },
    { method: "GET", path: () => "/api/bots" },
    { method: "POST", path: () => "/api/bots", body: () => JSON.stringify({ name: "Ghost" }) },
    { method: "GET", path: () => `/api/bots/${aliceBot}` },
    { method: "PATCH", path: () => `/api/bots/${aliceBot}`, body: () => JSON.stringify({ name: "Ghost" }) },
    { method: "DELETE", path: () => `/api/bots/${aliceBot}` },
    { method: "GET", path: () => `/api/bots/${aliceBot}/threads` },
    { method: "GET", path: () => `/api/threads/${threadId}/messages` },
    { method: "GET", path: () => `/api/threads/${threadId}/events?after=0` },
    { method: "POST", path: () => `/api/agents/${aliceBot}/runs`, body: () => runBody({ threadId, messages: [{ id: "m1", role: "user", content: "hi" }] }) },
    { method: "GET", path: () => "/api/search?q=hello" },
    { method: "GET", path: () => "/api/usage" },
    { method: "GET", path: () => "/api/secrets" },
    { method: "GET", path: () => "/api/mcp-servers" },
    { method: "GET", path: () => "/api/routines" },
    { method: "GET", path: () => "/api/notifications" },
    { method: "POST", path: () => `/api/admin/people/${bob}/revoke` },
    { method: "GET", path: () => "/api/admin/people" },
    { method: "GET", path: () => "/api/admin/sign-in-activity" },
  ];

  test.each(routes.map((route) => [`${route.method} ${route.path.toString().replace(/^\(\) => /, "")}`, route] as const))("%s without a session → 401", async (_name, route) => {
    const response = await harness.app.request(route.path(), {
      method: route.method,
      headers: { "content-type": "application/json", origin: TEST_ORIGIN },
      ...(route.body ? { body: route.body() } : {}),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  test("the public routes answer without a session: health, how to sign in, better-auth's own", async () => {
    expect((await harness.app.request("/health")).status).not.toBe(401);
    const config = AuthConfigResponseSchema.parse(await (await harness.app.request("/api/auth-config")).json());
    expect(config).toEqual({ mode: "providers", providers: [{ id: "google", name: "Google" }], desktop: { computers: true, webSession: true } });
    expect((await harness.app.request("/api/auth/get-session")).status).toBe(200);
  });

  test("x-user-id names nobody: alone it is 401; next to a session it changes nothing", async () => {
    expect((await harness.app.request("/api/bots", { headers: { "x-user-id": alice } })).status).toBe(401);
    const response = await harness.app.request("/api/me", { headers: { ...asUser(alice), "x-user-id": bob } });
    expect(MeResponseSchema.parse(await response.json()).user).toMatchObject({ id: alice, role: "member" });
    const listed = (await (await harness.app.request("/api/bots", { headers: { ...asUser(bob), "x-user-id": alice } })).json()) as { bots: Array<{ id: string }> };
    expect(listed.bots.map((bot) => bot.id)).not.toContain(aliceBot);
  });

  test("a state-changing request from an untrusted origin, or with no origin at all, is 403 and writes nothing", async () => {
    const count = async () => (await harness.db.select({ id: bots.id }).from(bots).where(eq(bots.userId, alice))).length;
    const before = await count();
    const post = (headers: Record<string, string>) => harness.app.request("/api/bots", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ name: "Forged" }) });
    const { cookie } = asUser(alice);
    const forged: Array<Record<string, string>> = [{ cookie: cookie!, origin: "https://evil.example" }, { cookie: cookie! }, { cookie: cookie!, origin: "null" }, { cookie: cookie!, referer: "https://evil.example/page" }];
    for (const headers of forged) {
      const response = await post(headers);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "origin_refused" });
    }
    expect(await count()).toBe(before);
    // A trusted Referer stands in for a missing Origin.
    expect((await post({ cookie: cookie!, referer: `${TEST_ORIGIN}/bots` })).status).toBe(201);
    expect(await count()).toBe(before + 1);
    // Reads are not refused for their origin.
    expect((await harness.app.request("/api/bots", { headers: { cookie: cookie!, origin: "https://evil.example" } })).status).toBe(200);
  });
});

describe.skipIf(!enabled)("single-user mode (OWNBOT_SINGLE_USER)", () => {
  let harness: AgentHarness;
  let scratch: ScratchDatabase;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
    harness = createAgentHarness({ database: scratch.handle, auth: (db) => createAppAuth(db, { mode: "single_user", trustedOrigins: [TEST_ORIGIN] }) });
    await ensureSingleUser(harness.db);
  });

  afterAll(async () => {
    await harness?.close();
    await scratch?.drop();
  });

  test("every request is the one dev user, an administrator, with no sign-in; a user header changes nothing", async () => {
    const other = crypto.randomUUID();
    const response = await harness.app.request("/api/me", { headers: { "x-user-id": other } });
    expect(MeResponseSchema.parse(await response.json())).toEqual({ user: { id: DEV_USER_ID, email: DEV_USER_EMAIL, name: null, role: "owner" }, timezone: null });
    expect(AuthConfigResponseSchema.parse(await (await harness.app.request("/api/auth-config")).json())).toEqual({ mode: "single_user", desktop: { computers: true, webSession: true } });
    // better-auth is not mounted: there is nothing to sign in to.
    expect((await harness.app.request("/api/auth/get-session")).status).not.toBe(200);
  });

  test("the origin check still holds: no cookie stands between another site and the API", async () => {
    const post = (headers: Record<string, string>) => harness.app.request("/api/bots", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ name: "Forged" }) });
    expect((await post({ origin: "https://evil.example" })).status).toBe(403);
    expect((await post({})).status).toBe(403);
    const created = await post({ origin: TEST_ORIGIN });
    expect(created.status).toBe(201);
    const { bot } = (await created.json()) as { bot: { id: string } };
    expect((await harness.app.request(`/api/bots/${bot.id}`, { method: "DELETE", headers: { origin: TEST_ORIGIN } })).status).toBeLessThan(300);
  });
});
