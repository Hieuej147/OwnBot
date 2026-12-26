import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { expect, test } from "vitest";
import {
  auditEvents, authorizeOwnerProviderRun, botComputers, botComputerSessions, claimRunLease, createBot, createThread, hostBotGrants, listOwnerProviderUsage,
  markInteractiveExecutionStarted, runs, threads, users, type Db, type OwnerProviderRunScope,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { admitRun } from "@ownbot/runner/executor/admit-run.ts";
import { asUser, createAgentHarness, signInAs } from "./harness.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("owner grants are audited, quota admission is serialized and revocation stops pending runs", async () => {
  const previous = process.env.MODEL_GATEWAY_ENABLED;
  process.env.MODEL_GATEWAY_ENABLED = "true";
  const scratch = await createScratchDatabase();
  const db: Db = scratch.handle.db;
  const harness = createAgentHarness({ database: scratch.handle });
  try {
    await migrate(db, { migrationsFolder });
    const people = await db.insert(users).values(["owner", "member", "admin"].map((name) => ({ email: name + "@example.test" }))).returning();
    const [owner, member, admin] = people.map(({ id }) => id) as [string, string, string];
    await signInAs(db, owner, "owner");
    await signInAs(db, member, "member");
    await signInAs(db, admin, "admin");
    const path = `/api/admin/people/${member}/owner-providers/claude`;
    const request = (actor: string, method: string, body?: unknown) => harness.app.request(path, {
      method, headers: { ...asUser(actor), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const grant = { mode: "owner_subscription", termsVersion: 1, dailyRunLimit: 1, concurrentRunLimit: null };
    expect((await request(admin, "PUT", grant)).status).toBe(403);
    expect((await request(owner, "PUT", { ...grant, termsVersion: 0 })).status).toBe(400);
    expect((await request(owner, "PUT", grant)).status).toBe(204);
    expect(await listOwnerProviderUsage(db, member)).toEqual([expect.objectContaining({
      provider: "claude", dailyRuns: 0, activeRuns: 0, dailyRunLimit: 1,
    })]);

    const bot = await createBot(db, { userId: owner, name: "Shared fixture", provider: "claude" });
    await db.insert(hostBotGrants).values({ userId: member, botId: bot.id, level: "chat" });
    await db.insert(botComputers).values({ userId: member, botId: bot.id, state: "running", generation: 1, fence: 1, providerKind: "fake" });
    const credentialRevision = crypto.randomUUID();
    const queue = async () => {
      const thread = await createThread(db, { userId: member, botId: bot.id });
      const runId = crypto.randomUUID();
      await admitRun(db, {
        actorId: member, bot, thread, runId, userMessages: [{ id: crypto.randomUUID(), text: "Fixture" }],
      }, { interactive: true });
      return { userId: member, threadId: thread.id, runId };
    };
    const start = async (): Promise<OwnerProviderRunScope> => {
      const scope = await queue();
      const lease = await claimRunLease(db, { ...scope, owner: crypto.randomUUID(), durationMs: 60_000, maxInteractive: 10 });
      if (!lease || typeof lease === "string") throw new Error("Run claim failed");
      await markInteractiveExecutionStarted(db, lease);
      const sessionId = crypto.randomUUID();
      await db.insert(botComputerSessions).values({ id: sessionId, userId: member, botId: bot.id, runId: scope.runId,
        generation: 1, fence: 1, lane: "interactive", leaseUntil: new Date(Date.now() + 60_000), createdAt: new Date() });
      return { ...lease, botId: bot.id, provider: "claude", mode: "owner_subscription", credentialRevision, generation: 1, computerFence: 1, sessionId };
    };
    const first = await start();
    const second = await start();
    const queued = await queue();
    const admissions = await Promise.all([authorizeOwnerProviderRun(db, first, true), authorizeOwnerProviderRun(db, second, true)]);
    expect(admissions.filter(Boolean)).toHaveLength(1);
    const selected = admissions[0] ? first : second;
    expect(await authorizeOwnerProviderRun(db, { ...selected, generation: 2 })).toBe(false);
    expect(await authorizeOwnerProviderRun(db, { ...selected, computerFence: 2 })).toBe(false);
    expect(await authorizeOwnerProviderRun(db, { ...selected, fence: selected.fence + 1 })).toBe(false);
    expect(await authorizeOwnerProviderRun(db, selected)).toBe(true);
    expect(await listOwnerProviderUsage(db, member)).toEqual([expect.objectContaining({ dailyRuns: 1, activeRuns: 1 })]);
    expect((await request(owner, "PUT", { ...grant, dailyRunLimit: null, concurrentRunLimit: 1 })).status).toBe(204);
    expect(await authorizeOwnerProviderRun(db, admissions[0] ? second : first, true)).toBe(false);
    expect(await authorizeOwnerProviderRun(db, selected)).toBe(true);

    expect((await request(owner, "DELETE")).status).toBe(204);
    expect(await authorizeOwnerProviderRun(db, selected)).toBe(false);
    expect((await db.query.runs.findFirst({ where: eq(runs.id, queued.runId) }))?.stopRequestedAt).toBeInstanceOf(Date);
    await expect(queue()).rejects.toMatchObject({ reason: "not_found" });
    const audit = await db.select().from(auditEvents);
    expect(audit.filter(({ eventType }) => eventType === "provider.owner_credential_used")).toEqual([
      expect.objectContaining({ userId: member, runId: selected.runId, botId: bot.id }),
    ]);
    expect(audit).toEqual(expect.arrayContaining([
      expect.objectContaining({ eventType: "person.owner_provider_granted", userId: owner, target: expect.objectContaining({ personId: member, termsVersion: "1" }) }),
      expect.objectContaining({ eventType: "person.owner_provider_revoked", userId: owner, target: expect.objectContaining({ personId: member }) }),
    ]));
    await db.delete(threads).where(eq(threads.id, selected.threadId));
    expect((await request(owner, "PUT", { mode: grant.mode, termsVersion: grant.termsVersion })).status).toBe(204);
    expect(await listOwnerProviderUsage(db, member)).toEqual([expect.objectContaining({
      dailyRuns: 1, activeRuns: 0, dailyRunLimit: null, concurrentRunLimit: null,
    })]);
  } finally {
    if (previous === undefined) delete process.env.MODEL_GATEWAY_ENABLED;
    else process.env.MODEL_GATEWAY_ENABLED = previous;
    await harness.close();
    await scratch.drop();
  }
}, 60_000);

test.skipIf(process.env.VERIFY_DATABASE !== "1")("a member with an owner grant lists models from the gateway catalog; others keep the hidden 404", async () => {
  const previous = process.env.MODEL_GATEWAY_ENABLED;
  process.env.MODEL_GATEWAY_ENABLED = "true";
  const scratch = await createScratchDatabase();
  const db: Db = scratch.handle.db;
  const catalog = { models: [{ id: "fixture-model", name: "Fixture model", efforts: [] }] };
  const asked: string[] = [];
  const harness = createAgentHarness({
    database: scratch.handle,
    ownerProviderCatalog: async (provider) => { asked.push(provider); return catalog; },
  });
  try {
    await migrate(db, { migrationsFolder });
    const people = await db.insert(users).values(["owner", "granted", "other"].map((name) => ({ email: name + "-catalog@example.test" }))).returning();
    const [owner, granted, other] = people.map(({ id }) => id) as [string, string, string];
    await signInAs(db, owner, "owner");
    await signInAs(db, granted, "member");
    await signInAs(db, other, "member");
    const call = (actor: string, method: string, path: string, body?: unknown) => harness.app.request(path, {
      method, headers: { ...asUser(actor), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const models = "/api/me/providers/codex/models";
    expect((await call(granted, "GET", models)).status).toBe(404);
    expect((await call(owner, "PUT", `/api/admin/people/${granted}/owner-providers/codex`,
      { mode: "owner_subscription", termsVersion: 1, dailyRunLimit: null, concurrentRunLimit: null })).status).toBe(204);
    const listed = await call(granted, "GET", models);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual(catalog);
    expect(asked).toEqual(["codex"]);
    const hidden = await call(other, "GET", models);
    expect([hidden.status, await hidden.json()]).toEqual([404, { error: "not_found" }]);
    expect((await call(granted, "GET", "/api/me/providers/claude/models")).status).toBe(404);
    expect(asked).toEqual(["codex"]);
  } finally {
    if (previous === undefined) delete process.env.MODEL_GATEWAY_ENABLED;
    else process.env.MODEL_GATEWAY_ENABLED = previous;
    await harness.close();
    await scratch.drop();
  }
}, 60_000);
