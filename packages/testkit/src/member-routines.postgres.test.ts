import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createSecretStore } from "@ownbot/adapters";
import { ApprovalInboxSchema, backgroundJobKey, BotHookSetupSchema, BotResponseSchema, ScheduleListResponseSchema, ScheduleResponseSchema } from "@ownbot/contracts";
import { auditEvents, claimHostOwner, createBot, getThreadForUser, hostMemberProviders, jobOutbox, loadExecutionIntent, offerDueSchedule, routineTasks, scheduleFires } from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { createApp } from "@ownbot/server";
import { ApprovalPending } from "@ownbot/runner/tools/governed.ts";
import { createDbSecretRecords } from "@ownbot/runner/services/secrets.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { nextRoutineRun } from "@ownbot/runner/services/schedule-timing.ts";
import { botHookRequest } from "./bot-hook-emulator.ts";
import { askBefore, asUser, scriptedRuntime, seedActor, signInAs } from "./harness.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("member routine permissions and ownership", () => {
  let scratch: ScratchDatabase;
  let owner: string;
  let admin: string;
  const db = () => scratch.handle.db;
  const runtime = scriptedRuntime();
  const connectorActors: string[] = [];
  let app: ReturnType<typeof createApp>;
  let handlers: ReturnType<typeof createRunWorker>["handlers"];
  const now = new Date();

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(db(), { migrationsFolder });
    owner = await seedActor(db());
    await claimHostOwner(db(), owner);
    admin = await seedActor(db());
    await signInAs(db(), admin, "admin");
    await db().insert(hostMemberProviders).values({ provider: "claude" });
    const secrets = createSecretStore({ records: createDbSecretRecords(db()), encryptionKey: "a-test-only-passphrase-of-32-characters" });
    app = createApp({ db: db(), secrets, runtime: runtime.runtime, routineNow: () => now, onRunExecutorReady(deps) {
      handlers = createRunWorker({ ...deps, host: { start: async () => {}, stop: async () => {}, completion: Promise.resolve() },
        connectorTools: async ({ userId }) => { connectorActors.push(userId); return []; },
      }).handlers;
    } });
  });
  afterAll(async () => { await scratch?.drop(); });

  const call = (actor: string, method: string, path: string, body?: unknown) => app.request(path, {
    method, headers: { ...asUser(actor), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  async function fixture() {
    const member = await seedActor(db());
    await signInAs(db(), member, "member");
    const bot = await createBot(db(), { userId: owner, name: "Shared" });
    const grant = (level: "chat" | "manage" | "none") => call(owner, "PUT", `/api/admin/people/${member}/access/bots/${bot.id}`, { level });
    return { member, bot, grant };
  }
  const draft = (botId: string) => ({ botId, name: "Report", cron: "0 9 * * *", timezone: "UTC", prompt: "Write a report" });
  async function create(actor: string, body: unknown, base = "/api/routines") {
    const response = await call(actor, "POST", base, body);
    expect(response.status).toBe(201);
    return ScheduleResponseSchema.parse(await response.json()).schedule;
  }
  async function list(actor: string, base = "/api/routines") {
    return ScheduleListResponseSchema.parse(await (await call(actor, "GET", base)).json()).schedules;
  }
  async function masked(response: Response) {
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  }

  test.each(["/api/routines", "/api/schedules"])("%s enforces bot grants and creator ownership", async (base) => {
    const { member, bot, grant } = await fixture();
    const other = await fixture();
    const own = await create(owner, draft(bot.id), base);
    await masked(await call(member, "POST", base, draft(bot.id)));
    await masked(await call(member, "POST", base, draft("bad-id")));
    expect((await grant("chat")).status).toBe(204);
    await masked(await call(member, "POST", base, { ...draft(bot.id), threadId: own.threadId }));
    const shared = await create(member, draft(bot.id), base);
    expect(await list(member, base)).toEqual([shared]);
    expect(await list(other.member, base)).toEqual([]);
    for (const manager of [owner, admin]) expect(await list(manager, base)).toEqual(expect.arrayContaining([expect.objectContaining({ id: shared.id, managed: true })]));
    for (const [method, suffix, body] of [
      ["GET", "/fires"], ["GET", "/runs"], ["PATCH", "", { name: "Edited" }],
      ["POST", "/enable"], ["POST", "/run"], ["DELETE", ""],
    ] as const) {
      await masked(await call(member, method, `${base}/${own.id}${suffix}`, body));
      await masked(await call(admin, method, `${base}/${shared.id}${suffix}`, body));
    }
    await masked(await call(other.member, "POST", `${base}/${shared.id}/disable`));
    await masked(await call(member, "POST", `${base}/${own.id}/disable`));
    await masked(await call(member, "PATCH", `${base}/${shared.id}`, { threadId: own.threadId }));
    expect((await call(member, "PATCH", `${base}/${shared.id}`, { name: "My report" })).status).toBe(200);
    expect((await call(admin, "POST", `${base}/${shared.id}/disable`)).status).toBe(200);
    expect((await call(member, "POST", `${base}/${shared.id}/enable`)).status).toBe(200);
    expect((await call(owner, "POST", `${base}/${shared.id}/disable`)).status).toBe(200);
    expect((await call(member, "DELETE", `${base}/${shared.id}`)).status).toBe(204);
    expect((await grant("manage")).status).toBe(204);
    await create(member, draft(bot.id), base);
    const privateBot = BotResponseSchema.parse(await (await call(member, "POST", "/api/bots", { name: "Private", runtime: { kind: "cli", provider: "claude" } })).json()).bot;
    await create(member, draft(privateBot.id), base);
    await masked(await call(other.member, "POST", base, draft(privateBot.id)));

    const trail = await db().select().from(auditEvents).where(and(eq(auditEvents.botId, bot.id), eq(auditEvents.userId, member)));
    expect(trail).toEqual(expect.arrayContaining([
      expect.objectContaining({ eventType: "routine.created", target: { routineId: shared.id, personId: member } }),
      expect.objectContaining({ eventType: "routine.updated", target: { routineId: shared.id, personId: member } }),
    ]));
  });

  test("the worker uses the creator's thread, credential lookup, and approval rules", async () => {
    const { member, bot, grant } = await fixture();
    expect((await grant("chat")).status).toBe(204);
    await askBefore(db(), member, ["rename_thread"]);
    const routine = await create(member, draft(bot.id));
    const scheduledFor = new Date(routine.nextRunAt!);
    await offerDueSchedule(db(), { userId: member, routineId: routine.id, scheduledFor, now: scheduledFor, durable: true, minIntervalMs: 300_000, next: nextRoutineRun });
    const [fire] = await db().select().from(scheduleFires).where(and(eq(scheduleFires.userId, member), eq(scheduleFires.scheduleId, routine.id)));
    const scope = { userId: member, threadId: routine.threadId, runId: fire!.runId! };
    expect(await getThreadForUser(db(), scope)).toMatchObject({ userId: member, botId: bot.id });
    expect(await loadExecutionIntent(db(), { ...scope, userId: owner })).toBeUndefined();
    const key = backgroundJobKey({ name: "run.continue", payload: scope });
    const [job] = await db().select().from(jobOutbox).where(and(eq(jobOutbox.userId, member), eq(jobOutbox.key, key)));
    runtime.next(async (input, emit) => {
      const run = { threadId: input.threadId, runId: input.runId };
      const messageId = crypto.randomUUID();
      const toolCallId = "routine-rename";
      const args = { title: "New routine title" };
      await emit({ type: "run.started", payload: run });
      await emit({ type: "thread.message.created", payload: { ...run, messageId, role: "assistant" } });
      await emit({ type: "tool.call.started", payload: { ...run, toolCallId, toolName: "rename_thread", parentMessageId: messageId } });
      await emit({ type: "tool.call.args", payload: { ...run, toolCallId, delta: JSON.stringify(args) } });
      await emit({ type: "tool.call.ended", payload: { ...run, toolCallId } });
      const rename = input.tools?.tools.find((tool) => tool.name === "rename_thread");
      if (!rename) throw new Error("Rename tool missing");
      try { await rename.execute(args, { toolCallId }); }
      catch (error) { if (!(error instanceof ApprovalPending)) throw error; }
      await emit({ type: "run.completed", payload: run });
    });
    await handlers["run.continue"](scope, { userId: member, key, revision: job!.revision });
    expect(connectorActors).toEqual([member]);
    const inbox = async (actor: string) => ApprovalInboxSchema.parse(await (await call(actor, "GET", "/api/approvals/inbox")).json()).items;
    expect(await inbox(member)).toEqual([expect.objectContaining({ threadId: scope.threadId, toolName: "rename_thread" })]);
    expect(await inbox(owner)).toEqual([]);
    const trail = await db().select().from(auditEvents).where(and(eq(auditEvents.userId, member), eq(auditEvents.runId, scope.runId), eq(auditEvents.threadId, scope.threadId)));
    expect(trail).toEqual(expect.arrayContaining([expect.objectContaining({ action: "rename_thread", decision: "ask", initiatorKind: "routine" })]));
  });

  test("none and host removal pause routines without transferring them or resuming on regrant", async () => {
    const { member, bot, grant } = await fixture();
    expect((await grant("manage")).status).toBe(204);
    const shared = await create(member, draft(bot.id));
    const own = await create(owner, draft(bot.id));
    expect((await grant("chat")).status).toBe(204);
    expect((await list(member))[0]).toMatchObject({ enabled: true });
    expect((await call(member, "POST", `/api/routines/${shared.id}/run`)).status).toBe(202);
    expect((await grant("none")).status).toBe(204);
    expect(await list(member)).toMatchObject([{ id: shared.id, enabled: false, pauseReason: "access_revoked" }]);
    const [fire] = await db().select().from(scheduleFires).where(and(eq(scheduleFires.userId, member), eq(scheduleFires.scheduleId, shared.id)));
    expect(fire).toMatchObject({ status: "skipped", reason: "access_revoked" });
    const scheduledFor = new Date(shared.nextRunAt!);
    expect(await offerDueSchedule(db(), { userId: member, routineId: shared.id, scheduledFor, now: scheduledFor, durable: true, minIntervalMs: 300_000, next: nextRoutineRun })).toBeUndefined();
    await masked(await call(member, "POST", `/api/routines/${shared.id}/enable`));
    await masked(await call(member, "POST", `/api/routines/${shared.id}/run`));
    expect((await grant("chat")).status).toBe(204);
    expect(await list(member)).toMatchObject([{ id: shared.id, enabled: false, pauseReason: "access_revoked" }]);
    expect((await call(member, "POST", `/api/routines/${shared.id}/enable`)).status).toBe(200);
    expect((await call(admin, "POST", `/api/admin/people/${member}/revoke`)).status).toBe(204);
    expect(await list(owner)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: shared.id, managed: true, enabled: false, pauseReason: "access_revoked" }),
      expect.objectContaining({ id: own.id, enabled: true }),
    ]));
    const pauses = await db().select().from(auditEvents).where(and(eq(auditEvents.botId, bot.id), eq(auditEvents.eventType, "routine.paused")));
    expect(pauses).toEqual(expect.arrayContaining([owner, admin].map((userId) => expect.objectContaining({ userId, target: { routineId: shared.id, personId: member, reason: "access_revoked" } }))));
  });

  test("webhook administration requires a manager and delivery groups use their own creators", async () => {
    const { member, bot, grant } = await fixture();
    expect((await grant("manage")).status).toBe(204);
    const path = `/api/bots/${bot.id}/integrations`;
    for (const [method, suffix] of [["GET", ""], ["POST", "/webhook/setup"], ["POST", "/github/rotate"], ["DELETE", "/webhook"]] as const) {
      await masked(await call(member, method, path + suffix));
    }
    for (const flag of ["webhookEnabled", "githubEnabled"]) {
      expect((await call(member, "POST", "/api/routines", { ...draft(bot.id), [flag]: true })).status).toBe(403);
      const routine = await create(member, { ...draft(bot.id), name: flag });
      expect((await call(member, "PATCH", `/api/routines/${routine.id}`, { [flag]: true })).status).toBe(403);
    }
    const configured = await call(admin, "POST", `${path}/webhook/setup`);
    expect(configured.status).toBe(201);
    const { secret } = BotHookSetupSchema.parse(await configured.json());
    expect((await call(owner, "GET", path)).status).toBe(200);
    const ownerRoutine = await create(owner, { ...draft(bot.id), prompt: "Owner hook", webhookEnabled: true });
    const adminRoutine = await create(admin, { ...draft(bot.id), prompt: "Admin hook", webhookEnabled: true });
    const request = botHookRequest({ provider: "webhook", body: "{}", secret, timestamp: String(Math.floor(now.getTime() / 1000)) });
    expect((await app.request(`/api/bots/${bot.id}/webhook`, request)).status).toBe(202);
    for (const [userId, routine] of [[owner, ownerRoutine], [admin, adminRoutine]] as const) {
      const [task] = await db().select().from(routineTasks).where(and(eq(routineTasks.userId, userId), eq(routineTasks.threadId, routine.threadId)));
      expect(task).toMatchObject({ userId, threadId: routine.threadId });
      expect(task?.prompt).toContain(routine.prompt);
      expect(task?.prompt).not.toContain(userId === owner ? adminRoutine.prompt : ownerRoutine.prompt);
    }
    expect((await app.request(`/api/bots/${bot.id}/webhook`, request)).status).toBe(409);
  });

  test("bot review is manager-only, rejects stale reviews and audits each lift", async () => {
    const { member, bot, grant } = await fixture();
    expect((await grant("manage")).status).toBe(204);
    const botPath = `/api/bots/${bot.id}`;
    const lift = `${botPath}/lift-restriction`;
    const edit = async (instructions: string) => {
      expect((await call(member, "PATCH", botPath, { instructions })).status).toBe(200);
      const { bot: changed } = BotResponseSchema.parse(await (await call(owner, "GET", botPath)).json());
      expect(changed.memberEdited).toBe(true);
      return { updatedAt: changed.updatedAt };
    };
    const stale = await edit("First edit");
    const current = await edit("Second edit");
    await masked(await call(member, "POST", lift, current));
    expect((await call(owner, "POST", lift, stale)).status).toBe(409);
    const adminLift = await call(admin, "POST", lift, current);
    expect(adminLift.status).toBe(200);
    expect(BotResponseSchema.parse(await adminLift.json()).bot).toMatchObject({ memberEdited: false, instructions: "Second edit" });
    expect((await call(owner, "POST", lift, await edit("Third edit"))).status).toBe(200);
    const audit = await db().select().from(auditEvents).where(and(eq(auditEvents.botId, bot.id), eq(auditEvents.eventType, "bot.restriction_lifted")));
    expect(audit.map(({ userId }) => userId).sort()).toEqual([owner, admin].sort());
  });
});
