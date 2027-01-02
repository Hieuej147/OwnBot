import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { expect, test, vi } from "vitest";
import {
  changeSharedProviderQuota, listSharedProviderUsage, updateHostMemberProvider, answerCliApproval, auditEvents, authorizeOwnerProviderRun, changeOwnerProviderGrant, createSchedule, fireScheduleNow, getRunForThreadUser, insertPolicyRule, jobOutbox, loadExecutionIntent, loadRunEventsThrough, providerAccounts, botComputers, botComputerSessions, claimRunLease, createBot, createThread, hostBotGrants, listOwnerProviderUsage,
  markRunExecutionStarted, setProviderNativeToolMode, runs, threads, usageRecords, users, type Db, type OwnerProviderRunScope,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { z } from "zod";
import { backgroundJobKey } from "@ownbot/contracts";
import { createCliRuntime } from "@ownbot/runner/executor/cli-runtime.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { admitRun } from "@ownbot/runner/executor/admit-run.ts";
import { asUser, createAgentHarness, signInAs } from "./harness.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1").each([
  ["claude", "owner_subscription"], ["kimi", "owner_subscription"], ["antigravity", "owner_api_key"],
] as const)("%s %s grants are audited, quota admission is serialized and revocation stops pending runs", async (provider, mode) => {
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
    const path = `/api/admin/people/${member}/owner-providers/${provider}`;
    const request = (actor: string, method: string, body?: unknown) => harness.app.request(path, {
      method, headers: { ...asUser(actor), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const grant = { mode, termsVersion: 1, dailyRunLimit: 1, concurrentRunLimit: null, dailyTokenLimit: 100, dailyCostLimitUsd: 2.5 };
    expect((await request(admin, "PUT", grant)).status).toBe(403);
    expect((await request(owner, "PUT", { ...grant, termsVersion: 0 })).status).toBe(400);
    expect((await request(owner, "PUT", { ...grant, dailyTokenLimit: 0 })).status).toBe(400);
    if (mode === "owner_api_key") expect((await request(owner, "PUT", { ...grant, mode: "owner_subscription" })).status).toBe(400);
    expect((await request(owner, "PUT", grant)).status).toBe(204);
    expect(await listOwnerProviderUsage(db, member)).toEqual([expect.objectContaining({
      provider, dailyRuns: 0, activeRuns: 0, dailyRunLimit: 1, dailyTokenLimit: 100, dailyCostLimitUsd: 2.5,
    })]);
    const peopleResponse = await harness.app.request("/api/admin/people", { headers: asUser(owner) });
    expect(peopleResponse.status).toBe(200);
    expect(await peopleResponse.json()).toMatchObject({
      people: expect.arrayContaining([expect.objectContaining({
        id: member, ownerProviders: [expect.objectContaining({ dailyTokens: 0, dailyCostUsd: null, dailyTokenLimit: 100, dailyCostLimitUsd: 2.5 })],
      })]),
    });

    const bot = await createBot(db, { userId: owner, name: "Shared fixture", provider });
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
      await markRunExecutionStarted(db, lease);
      const sessionId = crypto.randomUUID();
      await db.insert(botComputerSessions).values({ id: sessionId, userId: member, botId: bot.id, runId: scope.runId,
        generation: 1, fence: 1, lane: "interactive", leaseUntil: new Date(Date.now() + 60_000), createdAt: new Date() });
      return { ...lease, botId: bot.id, provider, mode, credentialRevision, generation: 1, computerFence: 1, sessionId };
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
    await db.insert(usageRecords).values({
      userId: member, botId: bot.id, threadId: selected.threadId, runId: selected.runId,
      provider, model: "fixture-model", source: "llm_call", usageMissing: false, inputTokens: 70, outputTokens: 40, costUsd: 1,
    });
    expect((await request(owner, "PUT", { ...grant, dailyRunLimit: null, concurrentRunLimit: null })).status).toBe(204);
    await expect(authorizeOwnerProviderRun(db, admissions[0] ? second : first, true)).rejects.toMatchObject({ limit: "dailyTokenLimit" });
    expect(await authorizeOwnerProviderRun(db, selected)).toBe(true);

    expect((await request(owner, "DELETE")).status).toBe(204);
    expect(await authorizeOwnerProviderRun(db, selected)).toBe(false);
    expect((await db.query.runs.findFirst({ where: eq(runs.id, queued.runId) }))?.stopRequestedAt).toBeInstanceOf(Date);
    await expect(queue()).rejects.toMatchObject({ reason: "provider_unavailable" });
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
      dailyRuns: 1, activeRuns: 0, dailyRunLimit: null, concurrentRunLimit: null, dailyTokens: 110, dailyCostUsd: 1,
      dailyTokenLimit: null, dailyCostLimitUsd: null,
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

test.skipIf(process.env.VERIFY_DATABASE !== "1").each(["approval", "routine"] as const)(
  "revoking an owner provider grant stops computer effects during a member %s",
  async (scenario) => {
    const saved = process.env.MODEL_GATEWAY_ENABLED;
    process.env.MODEL_GATEWAY_ENABLED = "true";
    const scratch = await createScratchDatabase();
    const { db } = scratch.handle;
    const pending = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const execute = vi.fn(async () => ({ ok: true }));
    const registry = new RunRegistry({ db });
    const worker = createRunWorker({
      db, runs: registry, listen: scratch.handle.listen,
      host: { async start() {}, async stop() {}, completion: Promise.resolve() },
      toolRegistry: [{
        name: "write_file", description: "Write a fixture file", inputSchema: z.object({}),
        intent: "write", recordsEffect: true, describe: () => ({}), execute,
      }],
      cliRuntime: () => createCliRuntime({
        provider: "claude",
        async start({ tools }) {
          return {
            async *turn() {
              expect(tools.list.map(({ name }) => name)).toContain("write_file");
              pending.resolve();
              await proceed.promise;
              await tools.call("write_file", {});
              yield { type: "done" };
            },
            async answerPermission() {},
            async close() {},
          };
        },
      }),
    });
    let running: Promise<void> | undefined;
    try {
      await migrate(db, { migrationsFolder });
      // OwnBot-only mode offers the governed file tool this fixture CLI calls.
      await setProviderNativeToolMode(db, "claude", "ownbot_only");
      const [owner, member] = await db.insert(users)
        .values([{ email: "owner@example.test" }, { email: "member@example.test" }]).returning();
      await signInAs(db, owner!.id, "owner");
      await signInAs(db, member!.id, "member");
      const userId = member!.id;
      expect(await changeOwnerProviderGrant(db, owner!.id, userId, "claude", { mode: "owner_api_key", termsVersion: 1 })).toBe("ok");
      const bot = await createBot(db, { userId, name: "Private computer", provider: "claude", memberPrivate: true });
      await worker.start();
      let scope: { userId: string; runId: string; threadId: string };
      if (scenario === "routine") {
        // Rules mode offers a write tool to an unattended run only through a rule.
        await insertPolicyRule(db, { userId, effect: "allow", match: { tools: ["write_file"] } });
        const routine = await createSchedule(db, { userId, botId: bot.id, name: "Fixture routine",
          cron: "0 9 * * *", timezone: "UTC", nextRunAt: new Date(), prompt: "Write a file." });
        if (typeof routine === "string") throw new Error(routine);
        const fire = await fireScheduleNow(db, { userId, id: routine.id });
        if (typeof fire === "string" || !("runId" in fire)) throw new Error("Fixture routine did not fire");
        scope = { userId, ...fire };
        const key = backgroundJobKey({ name: "run.continue", payload: scope });
        const [job] = await db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, key)));
        running = worker.handlers["run.continue"](scope, { userId, key, revision: job!.revision });
      } else {
        await insertPolicyRule(db, { userId, effect: "ask", match: { tools: ["write_file"] } });
        const thread = await createThread(db, { userId, botId: bot.id });
        scope = { userId, threadId: thread.id, runId: crypto.randomUUID() };
        await admitRun(db, { actorId: userId, bot, thread, runId: scope.runId,
          userMessages: [{ id: crypto.randomUUID(), text: "Write a file." }] }, { interactive: true });
        running = worker.wakeRun(scope);
      }
      await Promise.race([pending.promise, running.then(() => { throw new Error("Run ended before the computer call"); })]);
      let interruptId: string | undefined;
      if (scenario === "approval") {
        const attachment = registry.attach(scope.threadId, userId);
        if (!attachment) throw new Error("Approval fixture run is missing");
        proceed.resolve();
        for await (const frame of attachment.frames) {
          const event = frame as { name?: string; value?: { interruptId?: string } };
          if (event.name !== "ownbot.cli.approval") continue;
          interruptId = event.value?.interruptId;
          break;
        }
        expect(interruptId).toBeDefined();
      }
      expect(await changeOwnerProviderGrant(db, owner!.id, userId, "claude")).toBe("ok");
      if (interruptId) {
        expect(await answerCliApproval(db, { ...scope, botId: bot.id, interruptId }, { approved: true })).toBeUndefined();
      }
      proceed.resolve();
      await running;
      expect(execute).not.toHaveBeenCalled();
      expect(await getRunForThreadUser(db, scope)).toMatchObject({ stopRequestedAt: expect.any(Date) });
      const events = await loadRunEventsThrough(db, { ...scope, maxSeq: Number.MAX_SAFE_INTEGER });
      expect(events.at(-1)).toMatchObject({ type: "RUN_ERROR", payload: { code: "cancelled" } });
    } finally {
      proceed.resolve();
      await worker.stop();
      await running?.catch(() => {});
      await scratch.drop();
      if (saved === undefined) delete process.env.MODEL_GATEWAY_ENABLED;
      else process.env.MODEL_GATEWAY_ENABLED = saved;
    }
  }, 60_000,
);

test.skipIf(process.env.VERIFY_DATABASE !== "1")("a private sign-in does not require or depend on an owner provider grant", async () => {
  const saved = process.env.MODEL_GATEWAY_ENABLED;
  process.env.MODEL_GATEWAY_ENABLED = "true";
  const scratch = await createScratchDatabase();
  const { db } = scratch.handle;
  try {
    await migrate(db, { migrationsFolder });
    const [owner, member] = await db.insert(users)
      .values([{ email: "owner@example.test" }, { email: "member@example.test" }]).returning();
    await signInAs(db, owner!.id, "owner");
    await signInAs(db, member!.id, "member");
    const userId = member!.id;
    await db.insert(providerAccounts).values({
      userId, provider: "codex", state: "ready", homeRef: crypto.randomUUID(), homeGeneration: 1, revision: 1,
    });
    const bot = await createBot(db, { userId, name: "Private computer", provider: "codex", memberPrivate: true });
    const thread = await createThread(db, { userId, botId: bot.id });
    const runId = crypto.randomUUID();
    const scope = { userId, threadId: thread.id, runId };
    await admitRun(db, { actorId: userId, bot, thread, runId, userMessages: [] }, { interactive: true });
    expect((await loadExecutionIntent(db, scope))?.bot.personalProvider).toEqual({ mode: "own_sign_in", revision: 1 });
    expect(await changeOwnerProviderGrant(db, owner!.id, userId, "codex", { mode: "owner_api_key", termsVersion: 1 })).toBe("ok");
    expect(await changeOwnerProviderGrant(db, owner!.id, userId, "codex")).toBe("ok");
    expect(await getRunForThreadUser(db, scope)).toMatchObject({ status: "queued", stopRequestedAt: null });
  } finally {
    await scratch.drop();
    if (saved === undefined) delete process.env.MODEL_GATEWAY_ENABLED;
    else process.env.MODEL_GATEWAY_ENABLED = saved;
  }
}, 60_000);

test.skipIf(process.env.VERIFY_DATABASE !== "1").each(["opencode", "copilot"] as const)("%s Team key admissions share a fenced quota and become invalid when the owner disables sharing", async (provider) => {
  vi.stubEnv("MODEL_GATEWAY_ENABLED", "true");
  const scratch = await createScratchDatabase();
  const { db } = scratch.handle;
  const harness = createAgentHarness({ database: scratch.handle });
  try {
    await migrate(db, { migrationsFolder });
    const [owner, member] = await db.insert(users).values([
      { email: "team-owner@example.test" }, { email: "team-member@example.test" },
    ]).returning({ id: users.id });
    const ownerId = owner!.id;
    await signInAs(db, ownerId, "owner");
    await signInAs(db, member!.id, "member");
    const userId = member!.id;
    const bot = await createBot(db, { userId, name: "Team fixture", provider, memberPrivate: true });
    const setSharing = (allow: boolean) => updateHostMemberProvider(db, { actorId: owner!.id, provider, allow, termsAccepted: allow });
    const queue = async () => {
      const thread = await createThread(db, { userId, botId: bot.id });
      const runId = crypto.randomUUID();
      await admitRun(db, { actorId: userId, bot, thread, runId, userMessages: [] }, { interactive: true });
      return { userId, threadId: thread.id, runId };
    };
    await expect(queue()).rejects.toMatchObject({ reason: "provider_unavailable" });
    expect(await setSharing(true)).toBe("changed");
    expect(await listSharedProviderUsage(db, userId)).toEqual([]);
    expect(await changeSharedProviderQuota(db, owner!.id, userId, provider, { dailyRunLimit: null, concurrentRunLimit: 1 })).toBe("ok");
    await db.insert(botComputers).values({ userId, botId: bot.id, state: "running", generation: 1, fence: 1, providerKind: "fake" });
    const credentialRevision = crypto.randomUUID();
    async function start(): Promise<OwnerProviderRunScope> {
      const scope = await queue();
      const lease = await claimRunLease(db, { ...scope, owner: crypto.randomUUID(), durationMs: 60_000, maxInteractive: 10 });
      if (!lease || typeof lease === "string") throw new Error("Run claim failed");
      await markRunExecutionStarted(db, lease);
      const sessionId = crypto.randomUUID();
      await db.insert(botComputerSessions).values({ id: sessionId, userId, botId: bot.id, runId: scope.runId,
        generation: 1, fence: 1, lane: "interactive", leaseUntil: new Date(Date.now() + 60_000), createdAt: new Date() });
      return { ...lease, sessionId, botId: bot.id, provider, mode: "shared", credentialRevision, generation: 1, computerFence: 1 };
    }
    const first = await start();
    const second = await start();
    const admitted = await Promise.all([authorizeOwnerProviderRun(db, first, true), authorizeOwnerProviderRun(db, second, true)]);
    expect(admitted.filter(Boolean)).toHaveLength(1);
    const active = admitted[0] ? first : second;
    const refused = admitted[0] ? second : first;
    expect(await authorizeOwnerProviderRun(db, active, true)).toBe(true);
    expect(await authorizeOwnerProviderRun(db, { ...active, mode: "owner_api_key" })).toBe(false);
    expect(await listSharedProviderUsage(db, userId)).toEqual([
      expect.objectContaining({ provider, mode: "shared", dailyRuns: 1, activeRuns: 1 }),
    ]);
    expect(await changeSharedProviderQuota(db, owner!.id, userId, provider, { dailyRunLimit: 1, concurrentRunLimit: null })).toBe("ok");
    expect(await authorizeOwnerProviderRun(db, refused, true)).toBe(false);

    const quotaPath = `/api/admin/people/${userId}/team-providers/${provider}/quota`;
    const setQuota = (dailyCostLimitUsd: number) => harness.app.request(quotaPath, {
      method: "PUT", headers: { ...asUser(ownerId), "content-type": "application/json" },
      body: JSON.stringify({ dailyRunLimit: null, concurrentRunLimit: null, dailyTokenLimit: 100, dailyCostLimitUsd }),
    });
    expect((await setQuota(-1)).status).toBe(400);
    expect((await setQuota(1)).status).toBe(204);
    const record = {
      userId, botId: bot.id, threadId: active.threadId, runId: active.runId,
      provider, model: "fixture-model", source: "llm_call", usageMissing: false,
    } as const;
    const midnight = sql`date_trunc('day', now(), 'UTC')`;
    await db.insert(usageRecords).values([
      { ...record, inputTokens: 40, outputTokens: 30, costUsd: null, createdAt: midnight },
      { ...record, inputTokens: 10, outputTokens: 10, costUsd: 0, createdAt: midnight },
      { ...record, inputTokens: 100, outputTokens: 100, costUsd: 5, createdAt: sql`${midnight} - interval '1 millisecond'` },
      // This usage has no Team-key or owner credential admission, as with a personal sign-in.
      { ...record, runId: refused.runId, threadId: refused.threadId, inputTokens: 100, outputTokens: 100, costUsd: 5 },
    ]);
    const peopleResponse = await harness.app.request("/api/admin/people?teamQuotas=1", { headers: asUser(ownerId) });
    expect(peopleResponse.status).toBe(200);
    expect(await peopleResponse.json()).toMatchObject({
      people: expect.arrayContaining([expect.objectContaining({
        id: userId, sharedProviders: [expect.objectContaining({ provider, dailyTokens: 90, dailyCostUsd: 0, dailyTokenLimit: 100, dailyCostLimitUsd: 1 })],
      })]),
    });
    const workspace = await harness.app.request("/api/me/providers", { headers: asUser(userId) });
    expect(workspace.status).toBe(200);
    expect(await workspace.json()).toMatchObject({
      providers: expect.arrayContaining([expect.objectContaining({
        id: provider, sharedUsage: expect.objectContaining({ dailyTokens: 90, dailyCostUsd: 0, dailyTokenLimit: 100 }),
      })]),
    });
    // Replace the refused run with a fresh candidate. Its admission should not count the personal usage fixture.
    const under = await start();
    expect(await authorizeOwnerProviderRun(db, under, true)).toBe(true);
    await db.insert(usageRecords).values({ ...record, inputTokens: 1, outputTokens: 1, costUsd: 1.25 });
    await expect(authorizeOwnerProviderRun(db, refused, true)).rejects.toMatchObject({ limit: "dailyCostLimitUsd" });
    expect(await authorizeOwnerProviderRun(db, active, true)).toBe(true);
    expect(await setSharing(false)).toBe("changed");
    // Turning sharing off stops the member's running Team-key run, like revoking an owner grant.
    const [stopped] = await db.select({ stopRequestedAt: runs.stopRequestedAt }).from(runs)
      .where(and(eq(runs.threadId, active.threadId), eq(runs.id, active.runId)));
    expect(stopped?.stopRequestedAt).toBeInstanceOf(Date);
    expect(await authorizeOwnerProviderRun(db, active)).toBe(false);
    await expect(queue()).rejects.toMatchObject({ reason: "provider_unavailable" });
    expect(await setSharing(true)).toBe("changed");
    expect(await authorizeOwnerProviderRun(db, active)).toBe(false);
  } finally {
    await harness.close();
    await scratch.drop();
    vi.unstubAllEnvs();
  }
}, 60_000);

test.skipIf(process.env.VERIFY_DATABASE !== "1")("member model writes are ignored and each run uses the current grant model", async () => {
  const previous = process.env.MODEL_GATEWAY_ENABLED;
  process.env.MODEL_GATEWAY_ENABLED = "true";
  const scratch = await createScratchDatabase();
  const { db } = scratch.handle;
  const harness = createAgentHarness({ database: scratch.handle });
  const selected: (string | undefined)[] = [];
  const worker = createRunWorker({
    db, runs: new RunRegistry({ db }), listen: scratch.handle.listen,
    host: { async start() {}, async stop() {}, completion: Promise.resolve() },
    cliRuntime: () => createCliRuntime({
      provider: "claude",
      async start({ model }) {
        selected.push(model);
        return {
          async *turn() { yield { type: "done" }; },
          async answerPermission() {},
          async close() {},
        };
      },
    }),
  });
  try {
    await migrate(db, { migrationsFolder });
    const [owner, member] = await db.insert(users)
      .values([{ email: "owner-model@example.test" }, { email: "member-model@example.test" }]).returning();
    const userId = member!.id;
    await signInAs(db, owner!.id, "owner");
    await signInAs(db, userId, "member");
    const call = (actor: string, method: string, path: string, body?: unknown) => harness.app.request(path, {
      method, headers: { ...asUser(actor), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const grantPath = `/api/admin/people/${userId}/owner-providers/claude`;
    const save = async (model: string | null) => {
      expect((await call(owner!.id, "PUT", grantPath, { mode: "owner_subscription", termsVersion: 1, model })).status).toBe(204);
      const workspace = await call(userId, "GET", "/api/me/providers");
      expect(await workspace.json()).toMatchObject({ providers: expect.arrayContaining([
        expect.objectContaining({ id: "claude", access: "owner_subscription", ownerUsage: expect.objectContaining({ model }) }),
      ]) });
    };
    await save("host-model-one");
    const created = await call(userId, "POST", "/api/bots", {
      name: "Grant model fixture", runtime: { kind: "cli", provider: "claude" }, modelId: "member-create-model",
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ bot: { modelId: null } });
    const bot = await createBot(db, { userId, name: "Legacy model fixture", provider: "claude", modelId: "legacy-model" });
    const updated = await call(userId, "PATCH", `/api/bots/${bot.id}`, { name: "Renamed", modelId: "member-edit-model" });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ bot: { name: "Renamed", modelId: "legacy-model" } });
    const routine = await call(userId, "POST", "/api/routines", {
      botId: bot.id, name: "Grant model routine", prompt: "Say hello", cron: "0 9 * * *", modelId: "member-routine-model",
    });
    expect(routine.status).toBe(201);
    expect(await routine.json()).toMatchObject({ schedule: { modelId: null } });

    await worker.start();
    const run = async () => {
      const thread = await createThread(db, { userId, botId: bot.id });
      const scope = { userId, runId: crypto.randomUUID(), threadId: thread.id };
      await admitRun(db, {
        actorId: userId, bot, thread, runId: scope.runId,
        userMessages: [{ id: crypto.randomUUID(), text: "Fixture" }],
      }, { interactive: true });
      await worker.wakeRun(scope);
    };
    await run();
    await save("host-model-two");
    await run();
    await save(null);
    await run();
    expect(selected).toEqual(["host-model-one", "host-model-two", undefined]);
  } finally {
    await worker.stop();
    await harness.close();
    await scratch.drop();
    if (previous === undefined) delete process.env.MODEL_GATEWAY_ENABLED;
    else process.env.MODEL_GATEWAY_ENABLED = previous;
  }
}, 60_000);
