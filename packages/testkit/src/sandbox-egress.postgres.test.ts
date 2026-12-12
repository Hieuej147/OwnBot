import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SandboxEgressSchema } from "@ownbot/contracts";
import { FakeSandboxProvider } from "@ownbot/adapters";
import { type DatabaseHandle, auditEvents, botComputers, botSandboxEgress, claimBotComputer, createDb, deleteUsersByIds, recordBotComputer, releaseBotComputer } from "@ownbot/db";
import { createSandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { type AgentHarness, createAgentHarness, seededBotId, seedActor, asUser } from "./harness.ts";

/**
 * The sandbox network allowlist API: owner scope with the 404 mask,
 * strict validation, the operator ceiling, the revision bump and the audit row. Through the HTTP
 * routes on the test database.
 */
const enabled = process.env.VERIFY_DATABASE === "1";

const CEILING = new Set(["api.example.com", "pypi.org"]);

describe.skipIf(!enabled)("sandbox network allowlist", () => {
  let harness: AgentHarness;
  let observer: DatabaseHandle;
  const actors: string[] = [];
  let owner: string;
  let other: string;
  let botId: string;

  beforeAll(async () => {
    harness = createAgentHarness({ sandboxEgress: { ceiling: CEILING, available: true } });
    observer = createDb();
    owner = await seedActor(harness.db);
    other = await seedActor(harness.db);
    actors.push(owner, other);
    botId = await seededBotId(harness.app, owner);
  });

  afterAll(async () => {
    await deleteUsersByIds(observer.db, actors);
    await harness?.close();
    await observer?.close();
  });

  const request = (userId: string, path: string, init: { method?: string; body?: unknown } = {}) =>
    harness.app.request(`/api/bots/${path}/sandbox/egress`, {
      method: init.method ?? "GET",
      headers: { ...asUser(userId), "content-type": "application/json" },
      ...(init.body !== undefined ? { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) } : {}),
    });

  const egressOf = async (response: Response) => SandboxEgressSchema.parse(((await response.json()) as { egress: unknown }).egress);

  test("an unsaved bot has Web access and no additional hosts configured", async () => {
    const response = await request(owner, botId);
    expect(response.status).toBe(200);
    expect(await egressOf(response)).toEqual({ available: true, webAccess: true, enabled: false, hosts: [], revision: 1, effectiveHosts: [], blockedByOperator: [], updatedAt: null });
  });

  test("a save keeps the owner's hosts, enforces owner ∩ operator, bumps the revision and is audited", async () => {
    const response = await request(owner, botId, { method: "PUT", body: { enabled: true, hosts: ["pypi.org", "evil.example.net", "api.example.com"] } });
    expect(response.status).toBe(200);
    const egress = await egressOf(response);
    expect(egress).toMatchObject({ enabled: true, hosts: ["pypi.org", "evil.example.net", "api.example.com"], revision: 2, effectiveHosts: ["pypi.org", "api.example.com"], blockedByOperator: ["evil.example.net"] });

    const audits = await observer.db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.userId, owner), eq(auditEvents.eventType, "sandbox.egress_changed")))
      .orderBy(auditEvents.createdAt);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      botId,
      action: "sandbox.egress_update",
      initiatorKind: "person",
      decision: "allow",
      decisionSource: "user_request",
      carriedOut: true,
      target: { egressRevision: "2", egressEnabled: "true", egressHosts: "pypi.org,evil.example.net,api.example.com" },
    });

    // The same values again: no new revision, no new audit row.
    const same = await egressOf(await request(owner, botId, { method: "PUT", body: { enabled: true, hosts: ["pypi.org", "evil.example.net", "api.example.com"] } }));
    expect(same.revision).toBe(2);
    // Off keeps the list but allows nothing; every change is a new revision.
    const off = await egressOf(await request(owner, botId, { method: "PUT", body: { enabled: false, hosts: ["pypi.org"] } }));
    expect(off).toMatchObject({ enabled: false, revision: 3, effectiveHosts: [], blockedByOperator: [] });
    const count = await observer.db.select().from(auditEvents).where(and(eq(auditEvents.userId, owner), eq(auditEvents.eventType, "sandbox.egress_changed")));
    expect(count).toHaveLength(2);
    expect(await egressOf(await request(owner, botId))).toMatchObject({ enabled: false, hosts: ["pypi.org"], revision: 3 });
  });

  test("another user's bot, an unknown id and a malformed id are the same 404, before the body is read", async () => {
    for (const [userId, path] of [
      [other, botId],
      [owner, crypto.randomUUID()],
      [owner, "not-a-uuid"],
    ] as const) {
      for (const method of ["GET", "PUT"]) {
        const response = await request(userId, path, method === "PUT" ? { method, body: "{" } : {});
        expect(response.status, `${method} ${path}`).toBe(404);
        expect(await response.json()).toEqual({ error: "not_found" });
      }
    }
    const saved = await observer.db.select().from(botSandboxEgress).where(eq(botSandboxEgress.userId, other));
    expect(saved).toHaveLength(0);
  });

  test("invalid bodies are refused and change nothing", async () => {
    for (const body of [
      { enabled: true, hosts: ["*.example.com"] },
      { enabled: true, hosts: ["10.0.0.1"] },
      { enabled: true, hosts: ["Example.com"] },
      { enabled: true, hosts: ["api.example.com:443"] },
      { enabled: true, hosts: ["bücher.example"] },
      { enabled: true, hosts: ["pypi.org", "pypi.org"] },
      { enabled: true, hosts: [], revision: 99 },
      { enabled: "yes", hosts: [] },
      { enabled: true, hosts: Array.from({ length: 129 }, (_, index) => `h${index}.example.com`) },
    ]) {
      const response = await request(owner, botId, { method: "PUT", body });
      expect(response.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe("invalid_body");
    }
    expect(await egressOf(await request(owner, botId))).toMatchObject({ hosts: ["pypi.org"], revision: 3 });
  });

  test("an archived bot's list can be read but not changed", async () => {
    const created = await harness.app.request("/api/bots", { method: "POST", headers: { ...asUser(owner), "content-type": "application/json" }, body: JSON.stringify({ name: "Archived" }) });
    const { bot } = (await created.json()) as { bot: { id: string } };
    expect((await harness.app.request(`/api/bots/${bot.id}`, { method: "DELETE", headers: { ...asUser(owner) } })).status).toBeLessThan(300);
    expect((await request(owner, bot.id)).status).toBe(200);
    const response = await request(owner, bot.id, { method: "PUT", body: { enabled: true, hosts: ["pypi.org"] } });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "bot_archived" });
  });
});

describe.skipIf(!enabled)("sandbox network revoke at once", () => {
  let harness: AgentHarness;
  let observer: DatabaseHandle;
  const provider = new FakeSandboxProvider();
  const actors: string[] = [];
  let owner: string;
  let other: string;
  let botId: string;

  beforeAll(async () => {
    observer = createDb();
    harness = createAgentHarness({
      sandboxEgress: { ceiling: CEILING, available: true },
      sandbox: createSandboxLifecycle({ db: observer.db, provider, deployment: "test", egressCeiling: CEILING }),
    });
    owner = await seedActor(harness.db);
    other = await seedActor(harness.db);
    actors.push(owner, other);
    botId = await seededBotId(harness.app, owner);
  });

  afterAll(async () => {
    await deleteUsersByIds(observer.db, actors);
    await harness?.close();
    await observer?.close();
  });

  const put = (userId: string, body: unknown) =>
    harness.app.request(`/api/bots/${botId}/sandbox/egress`, { method: "PUT", headers: { ...asUser(userId), "content-type": "application/json" }, body: JSON.stringify(body) });
  const stops = () => provider.calls.filter((entry) => entry.method === "stop");
  const computer = async () => (await observer.db.select().from(botComputers).where(and(eq(botComputers.userId, owner), eq(botComputers.botId, botId))))[0]!;

  /** A running computer for the bot, as a finished operation leaves it; `hold` keeps the operation's lease (busy). */
  async function running(hold = false) {
    const claim = await claimBotComputer(observer.db, { userId: owner, botId, owner: crypto.randomUUID(), providerKind: "fake", leaseMs: 60_000 });
    if (typeof claim === "string") throw new Error(claim);
    await recordBotComputer(observer.db, { userId: owner, botId, owner: claim.owner, fence: claim.fence, state: "running", providerRef: `fake-${botId}` });
    if (!hold) await releaseBotComputer(observer.db, { userId: owner, botId, owner: claim.owner, fence: claim.fence });
    return claim;
  }

  test("a change of the effective policy removes the idle computer once; the same effective policy does not", async () => {
    await running();
    provider.calls.length = 0;
    expect((await put(owner, { enabled: true, hosts: ["pypi.org"] })).status).toBe(200);
    expect(stops()).toHaveLength(1);
    expect(await computer()).toMatchObject({ state: "stopped", providerRef: null, leaseOwner: null });
    const stoppedRows = await observer.db.select().from(auditEvents).where(and(eq(auditEvents.botId, botId), eq(auditEvents.eventType, "sandbox.computer_stopped")));
    expect(stoppedRows.map((row) => [row.userId, row.initiatorKind, row.target])).toEqual([[owner, "system", { computerGeneration: "1", stopReason: "egress_changed" }]]);

    await running();
    provider.calls.length = 0;
    // A host the operator blocks: a new revision, but the proxy would enforce the same hosts.
    expect((await put(owner, { enabled: true, hosts: ["pypi.org", "evil.example.net"] })).status).toBe(200);
    expect(stops()).toEqual([]);
    expect((await computer()).state).toBe("running");
  });

  test("a busy computer is left as it is (its next operation replaces the proxy); another user's PUT stops nothing", async () => {
    const claim = await running(true);
    const before = await computer();
    provider.calls.length = 0;
    expect((await put(owner, { enabled: false, hosts: [] })).status).toBe(200);
    expect(stops()).toEqual([]);
    expect(await computer()).toMatchObject({ state: before.state, fence: before.fence, generation: before.generation, leaseOwner: claim.owner });
    await releaseBotComputer(observer.db, { userId: owner, botId, owner: claim.owner, fence: claim.fence });

    expect((await put(other, { enabled: true, hosts: ["api.example.com"] })).status).toBe(404);
    expect(stops()).toEqual([]);
  });

  test("only the owner can switch Web access, and the change audits and revokes a busy generation", async () => {
    const patch = (userId: string, body: unknown) => harness.app.request(`/api/bots/${botId}/sandbox/egress`, {
      method: "PATCH", headers: { ...asUser(userId), "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const claim = await running(true);
    provider.calls.length = 0;
    const denied = await patch(other, { webAccess: false });
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual({ error: "not_found" });
    expect((await patch(owner, { webAccess: "false" })).status).toBe(400);
    expect(stops()).toHaveLength(0);

    const saved = await patch(owner, { webAccess: false });
    expect(saved.status).toBe(200);
    expect(SandboxEgressSchema.parse((await saved.json()).egress).webAccess).toBe(false);
    expect(stops()).toMatchObject([{ botId, generation: claim.row.generation }]);
    expect(await computer()).toMatchObject({ state: "stopped", leaseOwner: null, dirty: false });
    expect(await recordBotComputer(observer.db, { userId: owner, botId, owner: claim.owner, fence: claim.fence, state: "running" })).toBe(false);

    expect((await patch(owner, { webAccess: false })).status).toBe(200);
    expect(stops()).toHaveLength(1);
    const audits = await observer.db.select().from(auditEvents)
      .where(and(eq(auditEvents.userId, owner), eq(auditEvents.botId, botId), eq(auditEvents.eventType, "sandbox.egress_changed")));
    expect(audits.filter((row) => row.target.webAccess !== undefined)).toMatchObject([
      { target: { webAccess: "false" }, action: "sandbox.egress_update", initiatorKind: "person", carriedOut: true },
    ]);
  });
});

describe.skipIf(!enabled)("sandbox network save when the removal fails", () => {
  test("the save stands: 200 with the new list even when removing the idle computer throws", async () => {
    const observer = createDb();
    const lifecycle = createSandboxLifecycle({ db: observer.db, provider: new FakeSandboxProvider(), deployment: "test", egressCeiling: CEILING });
    const harness = createAgentHarness({
      sandboxEgress: { ceiling: CEILING, available: true },
      sandbox: { ...lifecycle, removeNow: async () => { throw new Error("the database went away"); } },
    });
    const owner = await seedActor(harness.db);
    try {
      const botId = await seededBotId(harness.app, owner);
      const response = await harness.app.request(`/api/bots/${botId}/sandbox/egress`, { method: "PUT", headers: { ...asUser(owner), "content-type": "application/json" }, body: JSON.stringify({ enabled: true, hosts: ["pypi.org"] }) });
      expect(response.status).toBe(200);
      expect(SandboxEgressSchema.parse((await response.json()).egress)).toMatchObject({ enabled: true, hosts: ["pypi.org"], revision: 2 });
    } finally {
      await deleteUsersByIds(observer.db, [owner]);
      await harness.close();
      await observer.close();
    }
  });
});
