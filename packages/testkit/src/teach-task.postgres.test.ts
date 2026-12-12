import { Hono } from "hono";
import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { backgroundJobKey, type CaptureReply } from "@ownbot/contracts";
import {
  createBot, createDb, createTeachSessionRepo, expireInterruptedTeachSessions, expireTeachSession, getBotForUser,
  hostBotGrants, jobOutbox, listAuditEvents, listBotSkills, loadMessages, setUserRole, teachSessions, users, type Db,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { createActionGateway, createDbAuditStore, createDbPolicySource } from "@ownbot/runner/gateway/gateway.ts";
import { mapHttpError } from "../../../apps/server/src/http/errors.ts";
import { teachTaskRoutes } from "../../../apps/server/src/routes/teach-task.ts";
import { createSkillService } from "../../../apps/server/src/services/skills.ts";
import { createTeachTaskService, postTeachDraft } from "../../../apps/server/src/services/teach-task.ts";
import { createTeachingCapture, recordDesktopTeachingLine } from "../../../apps/agent-computer/src/teach-capture.ts";

const fields = {
  name: "teach-monthly-report", description: "Download a monthly report", whenToUse: "On reporting day",
  steps: ["Click Export"], checks: ["Check the reporting period"], askFirst: [],
};
const input = { goal: "Download the monthly report", capability: "test-control-lease" };
type Scope = { userId: string; botId: string };

type TeachPorts = Parameters<typeof createTeachTaskService>[0];

function teaching(db: Db, overrides?: Pick<TeachPorts, "capture" | "protectedInput">) {
  const sessions = createTeachSessionRepo(db);
  const audit = createDbAuditStore(db);
  const skills = createSkillService(db);
  const draft = vi.fn(async (_input: Parameters<TeachPorts["draft"]>[0]) => JSON.stringify(fields));
  const service = createTeachTaskService({
    sessions,
    ownedBot: async (scope) => await getBotForUser(db, scope) ?? null,
    canUseProvider: async () => true,
    teachingLease: async () => ({ leaseId: crypto.randomUUID(), generation: 1, instance: "test-instance" }),
    capture: async (_scope, _lease, { action }): Promise<CaptureReply> => action === "stop"
      ? { status: "recorded", recording: { steps: [{ kind: "click", role: "button", label: "Export\u0000CSV" }], truncated: false } }
      : { status: "ok" },
    draft,
    audit,
    gateway: createActionGateway({ mode: "rules", audit, policies: createDbPolicySource(db) }),
    install: ({ userId, botId }, name, content, tx) => skills.installForBot(userId, botId, name, content, tx),
    publish: postTeachDraft,
    protectedInput: async () => ({ status: "unavailable" }),
    test: async () => ({ threadId: crypto.randomUUID(), runId: crypto.randomUUID() }),
    ...overrides,
  });
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("actorId", c.req.header("x-test-actor") ?? ""); await next(); });
  app.onError((error, c) => {
    const mapped = mapHttpError(error);
    if (!mapped) throw error;
    return mapped.kind === "response" ? mapped.response : c.json(mapped.body, mapped.status);
  });
  app.route("/bots/:botId/teaching", teachTaskRoutes(service));
  return {
    service, sessions, draft,
    request: ({ userId, botId }: Scope, path = "", method = "GET") => app.request(`/bots/${botId}/teaching${path}`, {
      method, headers: { "x-test-actor": userId },
    }),
  };
}

async function fixture(db: Db) {
  const userId = crypto.randomUUID();
  await db.insert(users).values({ id: userId, email: `${userId}@teach.test` });
  const addBot = async () => (await createBot(db, { userId, name: "Report demo", provider: "codex" })).id;
  const scope = { userId, botId: await addBot() };
  async function stored({ userId, botId }: Scope, id: string) {
    const [row] = await db.select().from(teachSessions)
      .where(and(eq(teachSessions.userId, userId), eq(teachSessions.botId, botId), eq(teachSessions.id, id)));
    return row;
  }
  return { db, ...teaching(db), scope, addBot, stored };
}

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("Teach a task against Postgres", () => {
  let scratch: ScratchDatabase;
  beforeAll(async () => {
    // Startup recovery touches every unfinished session. Keep it isolated from API and worker tests.
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
  });
  afterAll(async () => { await scratch?.drop(); });

  test("brokers a desktop demonstration while keeping protected input out of drafts and audit rows", async () => {
    const { db, scope, stored } = await fixture(scratch.handle.db);
    let add!: (step: unknown) => void;
    const recorder = createTeachingCapture(async (_signal, emit) => { add = emit; }, (text) => text);
    onTestFinished(recorder.clear);
    const privateValue = "fixture-teach-private-425";
    const deliver = vi.fn(async (value: string) => {
      add({ kind: "click", role: "button", label: value });
      return true;
    });
    const { service, draft } = teaching(db, {
      capture: (_scope, _lease, command) => recorder.command(command),
      protectedInput: (_scope, _lease, id, value) => recorder.protectedInput(id, () => deliver(value)),
    });
    const { id } = await service.start(scope, input);
    recordDesktopTeachingLine("focus browser", add);
    await service.protectedInput(scope, id, privateValue);
    expect(deliver).toHaveBeenCalledExactlyOnceWith(privateValue);
    expect(await service.stop(scope, id)).toMatchObject({ status: "draft" });
    const draftInput = draft.mock.calls[0]![0].user;
    expect(JSON.parse(draftInput).untrustedRecording.steps).toEqual([
      { kind: "desktop_focus", app: "browser" }, { kind: "protected_input", masked: true }, { kind: "click", role: "button", label: "" },
    ]);
    const audit = await listAuditEvents(db, { userId: scope.userId });
    expect(audit).toContainEqual(expect.objectContaining({ action: "teach_protected_input", target: {}, carriedOut: true }));
    expect(JSON.stringify([draftInput, await stored(scope, id), audit])).not.toContain(privateValue);
  });

  test("recreating the service preserves a draft and startup expires interrupted recordings and generations", async () => {
    const { db, service, sessions, scope, addBot, stored } = await fixture(scratch.handle.db);
    const { id } = await service.start(scope, input);
    const draft = await service.stop(scope, id);
    expect(draft).toMatchObject({ status: "draft", draft: { ...fields, source: "teach_task" } });
    const recording = { ...scope, botId: await addBot() };
    const drafting = { ...scope, botId: await addBot() };
    const original = await service.start(recording, input);
    const interrupted = await service.start(drafting, input);
    await sessions.withSession({ ...drafting, id: interrupted.id }, (_row, tx) =>
      sessions.update(tx, { ...drafting, id: interrupted.id }, { status: "drafting" }));

    const restarted = createDb(scratch.url);
    onTestFinished(() => restarted.close());
    expect(await expireInterruptedTeachSessions(restarted.db)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: original.id }), expect.objectContaining({ id: interrupted.id }),
    ]));
    const replacement = teaching(restarted.db).service;
    expect(await replacement.get(scope)).toMatchObject({ status: "draft", id });
    expect(await replacement.get(recording)).toBeNull();
    expect(await replacement.get(drafting)).toBeNull();
    expect(await stored(recording, original.id)).toMatchObject({ status: "expired", leaseId: null, recording: null });
    expect(await stored(drafting, interrupted.id)).toMatchObject({ status: "expired", leaseId: null, recording: null });
    expect(await stored(scope, id)).toMatchObject({ status: "draft", recording: null, leaseId: null });
    expect(await teaching(db).service.stop(scope, id)).toEqual(draft);
    expect(draft.status).toBe("draft");
    if (draft.status !== "draft" || !draft.threadId) throw new Error("Expected an inbox draft");
    const history = await loadMessages(db, { userId: scope.userId, threadId: draft.threadId });
    expect(history.filter((row) => row.id === id)).toEqual([expect.objectContaining({
      role: "assistant", content: { text: fields.description, teachDraft: {
        botId: scope.botId, sessionId: id, draft: { ...fields, source: "teach_task" }, truncated: false,
      } },
    })]);
  });

  test("a member with a bot grant cannot read or act on its owner's Teach session", async () => {
    const { db, scope, service, sessions, request, addBot } = await fixture(scratch.handle.db);
    const member = { ...scope, userId: crypto.randomUUID() };
    await db.insert(users).values({ id: member.userId, email: `${member.userId}@teach.test` });
    await setUserRole(db, member.userId, "member");
    await db.insert(hostBotGrants).values({ ...member, level: "manage" });
    const { id } = await service.start(scope, input);
    await service.stop(scope, id);
    expect(await sessions.get(member, id)).toBeUndefined();
    const otherBot = { ...scope, botId: await addBot() };
    expect(await sessions.get(otherBot, id)).toBeUndefined();
    for (const response of [
      await request(member), await request(member, `/${id}/stop`, "POST"),
      await request(member, `/${id}/save`, "POST"), await request(otherBot, `/${id}/stop`, "POST"),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
  });

  test("expiry hides the draft before the outbox consumer clears its stored contents", async () => {
    const { db, service, scope, stored, request } = await fixture(scratch.handle.db);
    const { id } = await service.start(scope, input);
    await service.stop(scope, id);
    const key = backgroundJobKey({ name: "teach.expire", payload: { ...scope, id } });
    const jobScope = and(eq(jobOutbox.userId, scope.userId), eq(jobOutbox.key, key));
    const [job] = await db.select().from(jobOutbox).where(jobScope);
    expect(job).toMatchObject({ operation: "enqueue", revision: 2, availableAt: (await stored(scope, id))?.expiresAt });
    await db.update(teachSessions).set({ expiresAt: sql`clock_timestamp() - interval '1 second'` })
      .where(and(eq(teachSessions.userId, scope.userId), eq(teachSessions.botId, scope.botId), eq(teachSessions.id, id)));
    expect(await service.get(scope)).toBeNull();
    expect((await request(scope, `/${id}/save`, "POST")).status).toBe(404);
    await expireTeachSession(db, { ...scope, id }, { userId: scope.userId, key, revision: 1 });
    expect(await stored(scope, id)).toMatchObject({ status: "draft" });
    await expireTeachSession(db, { ...scope, id }, { userId: scope.userId, key, revision: job!.revision });
    expect(await stored(scope, id)).toMatchObject({ status: "expired", goal: "", draft: null, recording: null });
    expect((await db.select().from(jobOutbox).where(jobScope))[0]).toMatchObject({ operation: "cancel" });
    await expect(service.start(scope, input)).resolves.toMatchObject({ status: "recording" });
  });

  test("Stop claims once, Save installs and pins atomically, and Discard clears a draft", async () => {
    const { db, service, scope, draft, stored, addBot } = await fixture(scratch.handle.db);
    const { id } = await service.start(scope, input);
    let entered!: () => void;
    let finish!: (answer: string) => void;
    const providerCalled = new Promise<void>((resolve) => { entered = resolve; });
    const providerResult = new Promise<string>((resolve) => { finish = resolve; });
    draft.mockImplementationOnce(() => { entered(); return providerResult; });
    const stopping = service.stop(scope, id);
    await providerCalled;
    try {
      expect(await stored(scope, id)).toMatchObject({
        status: "drafting", recording: { steps: [{ kind: "click", role: "button", label: "Export CSV" }] },
      });
      await expect(teaching(db).service.stop(scope, id)).rejects.toMatchObject({ code: "busy" });
    } finally {
      finish(JSON.stringify(fields));
      await stopping;
    }
    expect(draft).toHaveBeenCalledTimes(1);
    const edited = { ...fields, steps: ["Click Download CSV"] };
    const saved = await service.save(scope, id, edited);
    expect(saved).toMatchObject({ status: "saved", name: fields.name });
    expect(await service.save(scope, id, edited)).toEqual(saved);
    expect(await stored(scope, id)).toMatchObject({ status: "saved", draft: null });
    expect(await listBotSkills(db, scope)).toEqual([expect.objectContaining({
      enabled: true, skill: expect.objectContaining({ slug: fields.name }),
    })]);

    const otherScope = { ...scope, botId: await addBot() };
    const second = await service.start(otherScope, input);
    await service.stop(otherScope, second.id);
    await service.discard(otherScope, second.id);
    expect(await stored(otherScope, second.id)).toMatchObject({ status: "discarded", goal: "", draft: null, recording: null });
    expect(await service.get(otherScope)).toBeNull();
  });

  test("concurrent starts across bots cannot exceed the four sessions per user", async () => {
    const { service, scope, addBot } = await fixture(scratch.handle.db);
    const botIds = await Promise.all(Array.from({ length: 6 }, addBot));
    const starts = await Promise.allSettled(botIds.map((botId) => service.start({ ...scope, botId }, input)));
    expect(starts.filter((result) => result.status === "fulfilled")).toHaveLength(4);
    expect(starts.filter((result) => result.status === "rejected")).toEqual([
      { status: "rejected", reason: expect.objectContaining({ code: "busy" }) },
      { status: "rejected", reason: expect.objectContaining({ code: "busy" }) },
    ]);
  });
});
