import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { createSecretStore } from "@ownbot/adapters";
import { BotHookAcceptedSchema, BotHookSetupSchema, BotIntegrationListSchema } from "@ownbot/contracts";
import { BOT_HOOK_FAILURES_PER_MINUTE, BOT_HOOK_MAX_WAITING, BOT_HOOK_PER_MINUTE, BOT_HOOK_USER_PER_MINUTE, acceptBotHook, auditEvents, botHookDeliveries, botHookRates, claimRunLease, createBot, createRun, createSchedule, deleteUsersByIds, jobOutbox, listScheduleFires, loadExecutionIntent, markRoutineExecutionStarted, recordBotHookFailure, requestRunStop, routineTasks, runs, scheduleFires, schedules, settleQueuedRunStop, transitionRun } from "@ownbot/db";
import { type ScratchDatabase, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { createApp } from "@ownbot/server";
import { createDbSecretRecords } from "@ownbot/runner/services/secrets.ts";
import { createScheduleService } from "@ownbot/runner/services/schedules.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { createBotHookService } from "../../../apps/server/src/services/routine-hooks.ts";
import { botHookRequest } from "./bot-hook-emulator.ts";
import { asUser, seedActor } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("signed bot webhook and GitHub deliveries", () => {
  let scratch: ScratchDatabase;
  let userId: string;
  let others: string[];
  let now: Date;
  beforeAll(async () => { scratch = await createScratchDatabase(); await migrate(scratch.handle.db, { migrationsFolder }); });
  afterAll(async () => { await scratch?.drop(); });
  beforeEach(async () => {
    userId = crypto.randomUUID(); others = []; now = new Date();
    await seedActor(scratch.handle.db, userId);
  });
  afterEach(async () => { vi.restoreAllMocks(); await deleteUsersByIds(scratch.handle.db, [userId, ...others]); });
  const db = () => scratch.handle.db;
  async function actor() {
    const id = crypto.randomUUID(); others.push(id);
    await seedActor(db(), id); return id;
  }
  async function setup(provider: "webhook" | "github" = "webhook", owner = userId, existingBot?: Awaited<ReturnType<typeof seedBot>>) {
    const bot = existingBot ?? await seedBot(db(), { userId: owner });
    const secrets = createSecretStore({ records: createDbSecretRecords(db()), encryptionKey: "a-test-only-passphrase-of-32-characters" });
    const app = createApp({ db: db(), secrets, routineNow: () => now });
    const headers = { ...asUser(owner), "content-type": "application/json" };
    const configured = await app.request(`/api/bots/${bot.id}/integrations/${provider}/setup`, { method: "POST", headers });
    expect(configured.status).toBe(201); expect(configured.headers.get("cache-control")).toBe("no-store");
    const credentials = BotHookSetupSchema.parse(await configured.json());
    const routine = async (fields: { name?: string; prompt?: string; webhookEnabled?: boolean; githubEnabled?: boolean } = {}) => {
      const row = await createSchedule(db(), { userId: owner, botId: bot.id, prompt: "Handle the event", cron: "", timezone: "UTC", triggers: [], nextRunAt: null, webhookEnabled: provider === "webhook", githubEnabled: provider === "github", modelId: "ignored-routine-model", thinkingLevel: "xhigh", ...fields });
      if (typeof row === "string") throw new Error(row); return row;
    };
    const send = (body: string | Uint8Array, overrides: { id?: string; secret?: string; stamp?: string; headers?: Record<string, string>; botId?: string } = {}) => {
      const request = botHookRequest({ provider, secret: overrides.secret ?? credentials.secret, body, timestamp: overrides.stamp ?? String(Math.floor(now.getTime() / 1000)), deliveryId: overrides.id });
      return app.request(`/api/bots/${overrides.botId ?? bot.id}/${provider}`, { ...request, headers: { ...request.headers, ...overrides.headers } }, { incoming: { socket: { remoteAddress: `2001:db8:${owner.replaceAll("-", "").match(/.{4}/g)!.slice(0, 5).join(":")}` } } });
    };
    return { bot, app, headers, secrets, credentials, routine, send, provider };
  }
  const scopeOf = (threadId: string, runId: string) => ({ userId, threadId, runId });
  const claim = (threadId: string, runId: string) => claimRunLease(db(), { ...scopeOf(threadId, runId), owner: crypto.randomUUID(), durationMs: 30_000 });

  test.each(["webhook", "github"] as const)("%s snapshots five matching routines into one run and one continuation", async (provider) => {
    const at = await setup(provider);
    const owned = [];
    for (let n = 0; n < 6; n++) owned.push(await at.routine({ name: `Routine ${n}`, prompt: `Prompt ${n} with \`\`\` fence` }));
    const newest = owned[5]!;
    for (const row of owned) await db().update(schedules).set({ updatedAt: now }).where(and(eq(schedules.userId, userId), eq(schedules.id, row.id)));
    await db().update(schedules).set({ updatedAt: new Date(now.getTime() + 1) }).where(eq(schedules.id, newest.id));
    const expected = [newest, ...owned.slice(0, 5).sort((a, b) => a.id.localeCompare(b.id)).slice(0, 4)];
    const disabled = await at.routine({ name: "Disabled" });
    await createScheduleService(db()).disable(userId, disabled.id);
    await at.routine({ name: "Wrong trigger", webhookEnabled: provider !== "webhook", githubEnabled: provider !== "github" });
    const otherBot = await createBot(db(), { userId, name: "Unrelated bot" });
    const unrelated = await createSchedule(db(), { userId, botId: otherBot.id, name: "Wrong bot", prompt: "Must not be selected", cron: "", timezone: "UTC", triggers: [], nextRunAt: null, webhookEnabled: provider === "webhook", githubEnabled: provider === "github" });
    if (typeof unrelated === "string") throw new Error(unrelated);
    await db().update(schedules).set({ updatedAt: new Date(now.getTime() + 1000) }).where(eq(schedules.id, unrelated.id));
    const logs = captureLogs();
    try {
      const body = JSON.stringify({ private: "payload-sensitive-sentinel", userId: crypto.randomUUID(), botId: otherBot.id, threadId: unrelated.threadId, runId: crypto.randomUUID() });
      const responses = await Promise.all([at.send(body), at.send(body)]);
      expect(responses.map((response) => response.status).sort()).toEqual([202, 409]);
      const { runId } = BotHookAcceptedSchema.parse(await responses.find((response) => response.status === 202)!.json());
      const taskRows = await db().select().from(routineTasks).where(eq(routineTasks.userId, userId));
      expect(taskRows).toHaveLength(1); expect(taskRows[0]!.scheduleId).toBeNull();
      expect(taskRows[0]).toMatchObject({ modelId: at.bot.modelId, thinkingLevel: at.bot.thinkingLevel, untrustedPayload: { encoding: "utf8", data: body } });
      const intent = await loadExecutionIntent(db(), scopeOf(newest.threadId, runId!));
      expect(intent?.userMessages).toHaveLength(1); expect(intent?.bot.modelId).toBe(at.bot.modelId);
      expect(intent?.userMessages[0]!.text).not.toContain(body);
      expect(intent?.userMessages[0]!.text).not.toContain(unrelated.prompt);
      expect(intent?.userMessages[0]!.text.indexOf(newest.name)).toBeLessThan(intent!.userMessages[0]!.text.indexOf(expected[1]!.name));
      for (const row of expected) expect(intent?.userMessages[0]!.text).toContain(row.prompt);
      const fires = await db().select().from(scheduleFires).where(eq(scheduleFires.userId, userId));
      expect(fires).toHaveLength(5); expect(fires.map((row) => row.scheduleId).sort()).toEqual(expected.map((row) => row.id).sort());
      expect(fires.every((row) => row.runId === runId && row.runThreadId === newest.threadId)).toBe(true);
      const jobs = await db().select().from(jobOutbox).where(eq(jobOutbox.userId, userId));
      expect(jobs.filter((row) => row.operation === "enqueue").map((row) => row.job.name)).toEqual(["run.continue"]);
      const lease = await claim(newest.threadId, runId!);
      if (!lease || typeof lease === "string") throw new Error("Expected a run lease");
      await markRoutineExecutionStarted(db(), lease);
      for (const row of expected) expect((await listScheduleFires(db(), userId, row.id, 0, 10))![0]).toMatchObject({ runId, threadId: newest.threadId, status: "started", runStatus: "running" });
      const audit = await db().select().from(auditEvents).where(eq(auditEvents.userId, userId));
      for (const serialized of [JSON.stringify(logs.events), JSON.stringify(audit)]) {
        expect(serialized).not.toContain(body); expect(serialized).not.toContain(at.credentials.secret);
      }
    } finally { logs.restore(); }
  });

  test("an unmatched delivery is deduplicated without a fallback chat run", async () => {
    const at = await setup("github");
    expect(BotHookAcceptedSchema.parse(await (await at.send("{}")).json())).toEqual({ runId: null });
    await at.routine(); expect((await at.send("{}")).status).toBe(409);
    expect(await db().select().from(routineTasks).where(eq(routineTasks.userId, userId))).toEqual([]);
  });

  test("any full matched routine rejects the whole delivery and concurrent retries cannot exceed its cap", async () => {
    const at = await setup(); const first = await at.routine(); const second = await at.routine();
    const inserted = await db().insert(scheduleFires).values(Array.from({ length: BOT_HOOK_MAX_WAITING }, (_, n) => ({ userId, scheduleId: second.id, scheduledFor: new Date(now.getTime() + n * 1000), status: "pending", kind: "webhook" as const }))).returning();
    expect((await at.send("cap-one")).status).toBe(429);
    expect(await db().select().from(botHookDeliveries).where(eq(botHookDeliveries.userId, userId))).toEqual([]);
    expect(await db().select().from(routineTasks).where(eq(routineTasks.userId, userId))).toEqual([]);
    await db().delete(scheduleFires).where(eq(scheduleFires.id, inserted[0]!.id));
    expect((await Promise.all([at.send("cap-one"), at.send("cap-two")])).map((response) => response.status).sort()).toEqual([202, 429]);
    expect(await db().select().from(scheduleFires).where(eq(scheduleFires.scheduleId, first.id))).toHaveLength(1);
    expect(await db().select().from(scheduleFires).where(eq(scheduleFires.scheduleId, second.id))).toHaveLength(50);
    const [task] = await db().select().from(routineTasks).where(eq(routineTasks.userId, userId));
    const [run] = await db().select().from(runs).where(eq(runs.taskId, task!.id));
    const scope = scopeOf(task!.threadId, run!.id);
    expect(await requestRunStop(db(), scope)).toBe("requested");
    expect(await settleQueuedRunStop(db(), scope)).toBe(true);
    expect((await at.send("after-cancel")).status).toBe(202);
  });

  test("signature, timestamp and unknown targets share a fixed refusal; the old endpoint is gone", async () => {
    const at = await setup(); const routine = await at.routine();
    for (const overrides of [{ secret: "wrong" }, { botId: "malformed" }, { botId: crypto.randomUUID() }, { stamp: String(Math.floor(now.getTime() / 1000) - 301) }, { stamp: String(Math.floor(now.getTime() / 1000) + 301) }]) {
      const response = await at.send("{}", overrides); expect(response.status).toBe(401); expect(await response.json()).toEqual({ error: "unauthorized" });
    }
    expect((await at.app.request(`/api/routines/${routine.id}/hooks`, { method: "POST", headers: at.headers })).status).toBe(404);
    for (const id of [at.bot.id, "invalid", crypto.randomUUID()]) {
      const foreign = await actor();
      expect((await at.app.request(`/api/bots/${id}/integrations`, { headers: { ...asUser(foreign) } })).status).toBe(404);
    }
  });

  test.each(["webhook", "github"] as const)("%s bounds the body before target lookup and verifies the raw bytes", async (provider) => {
    const at = await setup(provider); await at.routine();
    for (const id of [at.bot.id, crypto.randomUUID(), "invalid"]) {
      const request = botHookRequest({ provider, secret: at.credentials.secret, body: "{}", timestamp: String(Math.floor(now.getTime() / 1000)) });
      expect((await at.app.request(`/api/bots/${id}/${provider}`, { ...request, headers: { ...request.headers, "content-length": "65537" } })).status).toBe(413);
      const headers = new Headers(request.headers); headers.delete("content-length");
      expect((await at.app.request(`/api/bots/${id}/${provider}`, { ...request, headers })).status).toBe(411);
    }
    expect((await at.send("{}", { headers: { "content-length": "1" } })).status).toBe(413);
    const result = BotHookAcceptedSchema.parse(await (await at.send(new Uint8Array([255, 0, 128]))).json());
    const task = (await db().select().from(routineTasks).where(eq(routineTasks.userId, userId)))[0]!;
    expect(task.untrustedPayload).toEqual({ encoding: "base64", data: "/wCA" }); expect(result.runId).not.toBeNull();
  });

  test("GitHub requires a delivery ID and neither sessions nor another bot's secret authenticate ingress", async () => {
    const at = await setup("github"); await at.routine();
    expect((await at.send("{}", { headers: { "x-github-delivery": "" } })).status).toBe(401);
    const foreign = await setup("github", await actor()); await foreign.routine();
    expect((await foreign.send("{}", { secret: at.credentials.secret })).status).toBe(401);
    expect((await at.send("{}", { secret: "wrong", headers: at.headers })).status).toBe(401);
    expect((await at.send("{}", { id: "delivery-one" })).status).toBe(202);
    expect((await at.send('{"changed":true}', { id: "delivery-one" })).status).toBe(409);
    expect((await at.send("{}", { id: "delivery-two" })).status).toBe(202);
  });

  test("a webhook at a cron boundary has a distinct ledger key and stable cursor", async () => {
    now = new Date(Math.floor(now.getTime() / 300_000) * 300_000);
    const at = await setup(); const routine = await at.routine();
    await createScheduleService(db(), { now: () => now }).update(userId, routine.id, { crons: ["*/5 * * * *"], timezone: "UTC" });
    await db().insert(scheduleFires).values({ userId, scheduleId: routine.id, scheduledFor: now, kind: "cron", status: "skipped" });
    expect((await at.send("{}")).status).toBe(202);
    const service = createScheduleService(db());
    const first = await service.fires(userId, routine.id, { offset: 0, limit: 1 });
    const second = await service.fires(userId, routine.id, { offset: 0, limit: 1, cursor: first.nextCursor! });
    expect(first.fires).toHaveLength(1); expect(second.fires).toHaveLength(1);
    expect(first.fires[0]!.id).not.toBe(second.fires[0]!.id);
  });

  test("verified quotas are scoped to bot and user, and failed verification does not spend them", async () => {
    const at = await setup(); await at.routine();
    const windowStart = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
    await db().insert(botHookRates).values({ userId, botId: at.bot.id, windowStart, count: BOT_HOOK_PER_MINUTE - 1 });
    expect((await at.send("bad", { secret: "wrong" })).status).toBe(401);
    expect((await at.send("last")).status).toBe(202); expect((await at.send("over")).status).toBe(429);
    const secondBot = await createBot(db(), { userId, name: "Second" });
    await db().insert(botHookRates).values({ userId, botId: secondBot.id, windowStart, count: BOT_HOOK_USER_PER_MINUTE - BOT_HOOK_PER_MINUTE - 1 });
    const third = await setup("webhook", userId, await createBot(db(), { userId, name: "Third" })); await third.routine();
    expect((await third.send("last-user-slot")).status).toBe(202);
    expect((await third.send("user-over")).status).toBe(429);
  });

  test("a failed client's budget is checked before decryption without blocking another client", async () => {
    const at = await setup(); await at.routine();
    const clientKey = createHash("sha256").update("blocked-client").digest("hex").slice(0, 32);
    for (let n = 0; n < BOT_HOOK_FAILURES_PER_MINUTE; n++) await recordBotHookFailure(db(), { clientKey, now });
    const load = vi.spyOn(at.secrets, "load");
    const service = createBotHookService({ db: db(), secrets: at.secrets, now: () => now });
    const request = botHookRequest({ provider: "webhook", secret: at.credentials.secret, body: "{}", timestamp: String(Math.floor(now.getTime() / 1000)) });
    await expect(service.preflight(at.bot.id, "webhook", new Headers(request.headers), "blocked-client")).rejects.toMatchObject({ code: "unauthorized" });
    expect(load).not.toHaveBeenCalled(); expect((await at.send("{}")).status).toBe(202);
  });

  test("rotation fences an in-flight acceptance and queued executions including approval continuations", async () => {
    const at = await setup(); const routine = await at.routine();
    const first = BotHookAcceptedSchema.parse(await (await at.send("first")).json());
    const source = (await db().select().from(botHookDeliveries).where(eq(botHookDeliveries.userId, userId)))[0]!;
    let loaded!: () => void; const ready = new Promise<void>((resolve) => { loaded = resolve; });
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    const originalLoad = at.secrets.load.bind(at.secrets);
    const load = vi.spyOn(at.secrets, "load").mockImplementationOnce(async (scope) => { const secret = await originalLoad(scope); loaded(); await held; return secret; });
    const service = createBotHookService({ db: db(), secrets: at.secrets, now: () => now });
    const wire = botHookRequest({ provider: "webhook", secret: at.credentials.secret, body: "in-flight", timestamp: String(Math.floor(now.getTime() / 1000)) });
    const inFlight = service.finish(await service.preflight(at.bot.id, "webhook", new Headers(wire.headers), "in-flight-client"), Buffer.from("in-flight"));
    void inFlight.catch(() => {});
    onTestFinished(async () => { release(); await inFlight.catch(() => {}); });
    await ready;
    const rotated = BotHookSetupSchema.parse(await (await at.app.request(`/api/bots/${at.bot.id}/integrations/webhook/rotate`, { method: "POST", headers: at.headers })).json());
    release();
    await expect(inFlight).rejects.toMatchObject({ code: "unauthorized" });
    load.mockRestore();
    expect(rotated.secret).not.toBe(at.credentials.secret);
    expect((await at.send("old")).status).toBe(401);
    expect(await acceptBotHook(db(), { userId, botId: at.bot.id, provider: "webhook", integrationId: source.integrationId, revision: source.revision, fingerprint: "stale-acceptance", payload: { encoding: "utf8", data: "{}" }, bodyBytes: 2, now })).toEqual({ status: "invalid" });
    expect(await claim(routine.threadId, first.runId!)).toBe("stopping");
    await settleQueuedRunStop(db(), scopeOf(routine.threadId, first.runId!));
    const fresh = BotHookAcceptedSchema.parse(await (await at.send("fresh", { secret: rotated.secret })).json());
    const lease = await claim(routine.threadId, fresh.runId!); expect(typeof lease).toBe("object");
    await transitionRun(db(), { threadId: routine.threadId, runId: fresh.runId!, from: ["running"], to: "waiting_input" });
    const [previous] = await db().select().from(runs).where(and(eq(runs.threadId, routine.threadId), eq(runs.id, fresh.runId!)));
    const continuation = await createRun(db(), { threadId: routine.threadId, taskId: previous!.taskId! });
    await at.app.request(`/api/bots/${at.bot.id}/integrations/webhook`, { method: "DELETE", headers: at.headers });
    expect(await claim(routine.threadId, continuation.id)).toBe("stopping");
  });

  test("disable then enable cannot revive accepted work and one routine cannot delete a shared task", async () => {
    const at = await setup(); const first = await at.routine(); const second = await at.routine();
    const accepted = BotHookAcceptedSchema.parse(await (await at.send("{}")).json());
    const [task] = await db().select().from(routineTasks).where(eq(routineTasks.userId, userId));
    const service = createScheduleService(db());
    await service.disable(userId, first.id); await service.enable(userId, first.id);
    await service.remove(userId, second.id);
    expect(await db().select().from(routineTasks).where(eq(routineTasks.userId, userId))).toHaveLength(1);
    expect(await claim(task!.threadId, accepted.runId!)).toBe("stopping");
  });

  test("turning off webhook leaves an accepted GitHub run authorized", async () => {
    const at = await setup("github"); const routine = await at.routine({ webhookEnabled: true });
    const accepted = BotHookAcceptedSchema.parse(await (await at.send("{}")).json());
    await createScheduleService(db()).update(userId, routine.id, { webhookEnabled: false });
    expect(typeof await claim(routine.threadId, accepted.runId!)).toBe("object");
  });

  test("busy deliveries stay queued in FIFO order without consuming a lease attempt", async () => {
    const at = await setup(); const routine = await at.routine();
    const active = await createRun(db(), { threadId: routine.threadId, status: "running" });
    const first = BotHookAcceptedSchema.parse(await (await at.send("one")).json());
    const second = BotHookAcceptedSchema.parse(await (await at.send("two")).json());
    expect(await claim(routine.threadId, first.runId!)).toBe("busy");
    expect((await db().select().from(runs).where(and(eq(runs.threadId, routine.threadId), eq(runs.id, first.runId!))))[0]).toMatchObject({ status: "queued", leaseFence: 0 });
    await transitionRun(db(), { threadId: routine.threadId, runId: active.id, from: ["running"], to: "completed", finishedAt: now });
    expect(await claim(routine.threadId, second.runId!)).toBe("busy");
    const contenders = await Promise.all([claim(routine.threadId, first.runId!), claim(routine.threadId, first.runId!)]);
    expect(contenders.filter((result) => result && typeof result === "object")).toHaveLength(1);
  });

  test("metadata never returns a secret, referenced secrets cannot be deleted, and revoke removes the credential", async () => {
    const at = await setup(); await at.routine();
    const listed = BotIntegrationListSchema.parse(await (await at.app.request(`/api/bots/${at.bot.id}/integrations`, { headers: at.headers })).json());
    expect(JSON.stringify(listed)).not.toContain(at.credentials.secret);
    await expect(at.secrets.delete({ userId, id: at.credentials.secretId })).rejects.toMatchObject({ code: "secret_in_use" });
    expect((await at.app.request(`/api/bots/${at.bot.id}/integrations/webhook`, { method: "DELETE", headers: at.headers })).status).toBe(204);
    await expect(at.secrets.load({ userId, id: at.credentials.secretId })).rejects.toMatchObject({ code: "not_found" });
    expect((await at.send("{}")).status).toBe(401);
  });
});
