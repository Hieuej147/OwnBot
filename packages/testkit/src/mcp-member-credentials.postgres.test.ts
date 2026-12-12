import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vitest";
import { createSecretStore } from "@ownbot/adapters";
import { backgroundJobKey, McpCredentialStatusSchema, McpCredentialsResponseSchema, McpServerResponseSchema, ScheduleResponseSchema } from "@ownbot/contracts";
import {
  auditEvents, claimHostOwner, createBot, insertPolicyRule, jobOutbox, mcpMemberCredentials,
  offerDueSchedule, scheduleFires,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { createMcpMemberCredentialStore } from "@ownbot/runner/services/mcp-member-credentials.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { nextRoutineRun } from "@ownbot/runner/services/schedule-timing.ts";
import { createDbSecretRecords } from "@ownbot/runner/services/secrets.ts";
import { createApp } from "@ownbot/server";
import { asUser, postRun, readSseEvents, runBody, scriptedRuntime, seedActor, signInAs } from "./harness.ts";
import { startMcpEmulator } from "./mcp-emulator.ts";

const OWNER_TOKEN = "fixture-owner-mcp-account";
const MEMBER_TOKEN = "fixture-member-mcp-account";
const OTHER_TOKEN = "fixture-other-mcp-account";
const HEADER = "X-Fixture-Mcp-Account";
const CONNECT_PATH = "/api/mcp-servers/credentials";
const tool = { name: "lookup", description: "Look up a record", inputSchema: { type: "object" as const }, annotations: { readOnlyHint: true } };

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("per-member MCP credentials", () => {
  let scratch: ScratchDatabase;
  let owner: string;
  const db = () => scratch.handle.db;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(db(), { migrationsFolder });
    owner = await seedActor(db());
    expect(await claimHostOwner(db(), owner)).toBe(true);
  });
  afterAll(async () => { await scratch?.drop(); });

  async function fixture({ hostSecret = true, durable = false } = {}) {
    const member = await seedActor(db());
    const other = await seedActor(db());
    const admin = await seedActor(db());
    await signInAs(db(), admin, "admin");
    const bot = await createBot(db(), { userId: owner, name: "Shared" });
    const slug = `docs-${bot.id.slice(0, 8)}`;
    const toolName = `mcp__${slug}__${tool.name}`;
    for (const userId of [member, other, owner]) {
      await insertPolicyRule(db(), { userId, effect: "allow", match: { tools: [toolName] } });
    }
    const emulator = await startMcpEmulator({
      transport: "streamable_http",
      tools: (headers) => [{ ...tool, description: `Look up: ${headers[HEADER.toLowerCase()]}` }],
      onCall: (_name, _args, headers) => ({ content: [{ type: "text", text: String(headers[HEADER.toLowerCase()]) }] }),
    });
    onTestFinished(emulator.close);
    const key = "generated-for-tests-only-32-characters";
    const secrets = createSecretStore({ records: createDbSecretRecords(db()), encryptionKey: key });
    const store = createMcpMemberCredentialStore(db(), key);
    const runtime = scriptedRuntime();
    const now = new Date();
    let handlers!: ReturnType<typeof createRunWorker>["handlers"];
    const app = createApp({
      db: db(), durable, secrets, mcpMemberCredentials: store, runtime: runtime.runtime, routineNow: () => now,
      mcp: { origins: new Set([emulator.origin]), privateOrigins: new Set([emulator.origin]) },
      onRunExecutorReady(deps) {
        onTestFinished(() => deps.runs.drain());
        handlers = createRunWorker({ ...deps, host: { start: async () => {}, stop: async () => {}, completion: Promise.resolve() } }).handlers;
      },
    });
    const call = async (actor: string, method: string, path: string, body?: unknown) => app.request(path, {
      method, headers: { ...asUser(actor), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const secret = hostSecret ? await secrets.put(OWNER_TOKEN, { userId: owner, name: slug }) : undefined;
    const created = await call(owner, "POST", "/api/mcp-servers", {
      slug, name: "Documents", endpoint: emulator.url, transport: "streamable_http",
      ...(secret ? { secretId: secret.id, secretHeader: HEADER } : { memberCredentialHeader: HEADER }),
    });
    expect(created.status).toBe(201);
    const { server } = McpServerResponseSchema.parse(await created.json());
    const path = `/api/mcp-servers/${server.id}`;
    const credentialPath = `${path}/credential`;
    const grantPath = (userId: string) => `/api/admin/people/${userId}/access/mcp-servers/${server.id}`;
    for (const userId of [member, other]) {
      expect((await call(owner, "PUT", `/api/admin/people/${userId}/access/bots/${bot.id}`, { level: "chat" })).status).toBe(204);
    }
    expect((await call(owner, "PUT", `/api/bots/${bot.id}/mcp-servers/${server.id}`, { allowAllTools: true, allowedTools: [] })).status).toBe(200);
    const grantMcp = (userId: string) => call(owner, "PUT", grantPath(userId), {});
    const status = async (userId: string) => McpCredentialStatusSchema.parse(await (await call(userId, "GET", credentialPath)).json());
    const connect = async (userId: string, value: string) => call(userId, "PUT", credentialPath, { value, serverRevision: (await status(userId)).serverRevision });
    const fromMcp = (since: number) => [...new Set(emulator.requests.slice(since).map(({ headers }) => headers[HEADER.toLowerCase()]))];

    function prepareRun(useTool: boolean, beforeCall?: () => Promise<unknown>) {
      const observed: { tools?: string[]; result?: unknown; refused?: boolean } = {};
      runtime.next(async (input, emit) => {
        const context = { threadId: input.threadId, runId: input.runId };
        await emit({ type: "run.started", payload: context });
        observed.tools = input.tools?.tools.map(({ name }) => name);
        if (useTool) {
          const entry = input.tools?.tools.find(({ name }) => name === toolName);
          if (!entry) throw new Error("Expected MCP tool to be offered");
          const messageId = crypto.randomUUID();
          const toolCallId = "mcp-lookup";
          await emit({ type: "thread.message.created", payload: { ...context, messageId, role: "assistant" } });
          await emit({ type: "tool.call.started", payload: { ...context, toolCallId, toolName, parentMessageId: messageId } });
          await emit({ type: "tool.call.args", payload: { ...context, toolCallId, delta: "{}" } });
          await emit({ type: "tool.call.ended", payload: { ...context, toolCallId } });
          await beforeCall?.();
          try {
            observed.result = await entry.execute({}, { toolCallId });
          } catch (error) {
            if (!beforeCall) throw error;
            observed.refused = error instanceof Error && "code" in error && error.code === "refused";
          }
        }
        await emit({ type: "run.completed", payload: context });
      });
      return observed;
    }

    async function chat(userId: string, useTool: boolean, beforeCall?: () => Promise<unknown>) {
      const observed = prepareRun(useTool, beforeCall);
      const response = await postRun(app, { userId, botId: bot.id, body: runBody({
        threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "Look up the record" }],
      }) });
      expect(response.status).toBe(200);
      const frames = await readSseEvents(response);
      expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "success" } });
      return { ...observed, frames };
    }
    return { app, now, member, other, admin, bot, toolName, path, credentialPath, grantPath, call, status, connect, grantMcp, emulator,
      store, server, fromMcp, chat, prepareRun, handlers };
  }

  async function hidden(response: Response) {
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  }

  test("chooses the asking member's account and only uses the host account after owner opt-in", async () => {
    const f = await fixture();
    const logs = captureLogs();
    onTestFinished(logs.restore);
    expect((await f.grantMcp(f.member)).status).toBe(204);
    expect((await f.chat(f.member, false)).tools).not.toContain(f.toolName);
    expect(f.emulator.requests).toEqual([]);
    await hidden(await f.call(f.admin, "PATCH", f.path, { shareOwnerCredential: true }));
    const connected = await f.connect(f.member, MEMBER_TOKEN);
    expect(connected.status).toBe(204);
    expect(await connected.text()).toBe("");
    const fromMember = await f.chat(f.member, true);
    expect(f.fromMcp(0)).toEqual([MEMBER_TOKEN]);
    expect(JSON.stringify(fromMember.result)).toContain("[redacted]");
    expect(JSON.stringify(fromMember)).not.toContain(MEMBER_TOKEN);
    expect(JSON.stringify(logs.events)).not.toContain(MEMBER_TOKEN);

    expect((await f.call(owner, "PATCH", f.path, { shareOwnerCredential: true })).status).toBe(200);
    const memberNext = f.emulator.requests.length;
    await f.chat(f.member, true);
    expect(f.fromMcp(memberNext)).toEqual([MEMBER_TOKEN]);
    const removed = await f.call(f.member, "DELETE", f.credentialPath);
    expect(removed.status).toBe(204);
    const ownerNext = f.emulator.requests.length;
    const fallbackRun = await f.chat(f.member, true);
    expect(f.fromMcp(ownerNext)).toEqual([OWNER_TOKEN]);
    expect(JSON.stringify(fallbackRun.result)).toContain("[redacted]");
    expect(JSON.stringify(fallbackRun)).not.toContain(OWNER_TOKEN);

    expect((await f.call(owner, "PATCH", f.path, { shareOwnerCredential: false })).status).toBe(200);
    const disabled = f.emulator.requests.length;
    expect((await f.chat(f.member, false)).tools).not.toContain(f.toolName);
    expect(f.fromMcp(disabled)).toEqual([]);
    const audit = await db().select().from(auditEvents).where(eq(auditEvents.eventType, "mcp.credential_changed"));
    expect(audit.filter(({ target }) => target.serverId === f.server.id)).toEqual(expect.arrayContaining(
      [[f.member, "connect"], [f.member, "disconnect"], [owner, "share"], [owner, "unshare"]].map(([userId, action]) =>
        expect.objectContaining({ userId, action: `mcp.credential.${action}`, target: { serverId: f.server.id } })),
    ));
    expect(JSON.stringify(audit)).not.toContain(MEMBER_TOKEN);
    expect(JSON.stringify(audit)).not.toContain(OWNER_TOKEN);
  });

  test("keeps credentials actor-scoped and removes access during a run when the grant is revoked", async () => {
    const f = await fixture({ hostSecret: false });
    expect((await f.grantMcp(f.member)).status).toBe(204);
    expect((await f.connect(f.member, MEMBER_TOKEN)).status).toBe(204);
    const [row] = await db().select().from(mcpMemberCredentials).where(and(
      eq(mcpMemberCredentials.userId, f.member), eq(mcpMemberCredentials.serverId, f.server.id),
    ));
    expect(row?.ciphertext).toMatch(/^v2:/);
    expect(JSON.stringify(row)).not.toContain(MEMBER_TOKEN);
    await expect(f.store.load({ userId: f.other, serverId: f.server.id, id: row!.id })).rejects.toMatchObject({ code: "not_found" });

    for (const id of [f.server.id, row!.id, "not-a-uuid"]) {
      await hidden(await f.call(f.other, "GET", `/api/mcp-servers/${id}/credential`));
      await hidden(await f.call(f.other, "PUT", `/api/mcp-servers/${id}/credential`, { value: OTHER_TOKEN, serverRevision: 1 }));
      await hidden(await f.call(f.other, "DELETE", `/api/mcp-servers/${id}/credential`));
    }
    expect((await f.grantMcp(f.other)).status).toBe(204);
    expect(await f.status(f.other)).toMatchObject({ connected: false });
    await hidden(await f.call(f.other, "DELETE", f.credentialPath));
    const response = await f.call(f.member, "GET", CONNECT_PATH);
    const raw = await response.text();
    for (const privateValue of [MEMBER_TOKEN, HEADER, f.emulator.url, row!.id, row!.ciphertext]) expect(raw).not.toContain(privateValue);
    expect(McpCredentialsResponseSchema.parse(JSON.parse(raw)).connections).toMatchObject([{ serverId: f.server.id, connected: true }]);
    const serverJson = await (await f.call(f.member, "GET", f.path)).text();
    expect(serverJson).not.toContain(HEADER);
    expect(serverJson).not.toContain(f.emulator.url);

    const refused = await f.chat(f.member, true, async () => {
      expect((await f.call(owner, "DELETE", f.grantPath(f.member))).status).toBe(204);
    });
    expect(refused.refused).toBe(true);
    expect(f.emulator.calls).toEqual([]);
    await hidden(await f.call(f.member, "GET", f.credentialPath));
    await expect(f.store.load({ userId: f.member, serverId: f.server.id, id: row!.id })).rejects.toMatchObject({ code: "not_found" });
    expect((await f.grantMcp(f.member)).status).toBe(204);
    expect(await f.status(f.member)).toMatchObject({ connected: false });
  });

  test("a member-edited bot never uses manager credentials and can still use the member's token", async () => {
    const f = await fixture();
    expect((await f.grantMcp(f.member)).status).toBe(204);
    expect((await f.call(owner, "PATCH", f.path, { shareOwnerCredential: true })).status).toBe(200);
    expect((await f.call(owner, "PUT", `/api/admin/people/${f.member}/access/bots/${f.bot.id}`, { level: "manage" })).status).toBe(204);
    expect((await f.call(f.member, "PATCH", `/api/bots/${f.bot.id}`, { instructions: "Use the lookup tool." })).status).toBe(200);

    expect((await f.chat(f.member, false)).tools).not.toContain(f.toolName);
    expect((await f.chat(owner, false)).tools).not.toContain(f.toolName);
    expect(f.emulator.requests).toEqual([]);
    expect((await f.connect(f.member, MEMBER_TOKEN)).status).toBe(204);
    await f.chat(f.member, true);
    expect(f.fromMcp(0)).toEqual([MEMBER_TOKEN]);
  });

  test("replaces a personal token and invalidates the connection when its destination changes", async () => {
    const f = await fixture({ hostSecret: false });
    expect((await f.grantMcp(f.member)).status).toBe(204);
    expect((await f.connect(f.member, MEMBER_TOKEN)).status).toBe(204);
    await f.chat(f.member, true);
    const afterFirst = f.emulator.requests.length;
    expect((await f.connect(f.member, OTHER_TOKEN)).status).toBe(204);
    await f.chat(f.member, true);
    expect(f.fromMcp(afterFirst)).toEqual([OTHER_TOKEN]);

    const { serverRevision } = await f.status(f.member);
    expect((await f.call(owner, "PATCH", f.path, { endpoint: `${f.emulator.url}/changed` })).status).toBe(200);
    expect(await f.status(f.member)).toMatchObject({ connected: false });
    await hidden(await f.call(f.member, "PUT", f.credentialPath, { value: MEMBER_TOKEN, serverRevision }));
    const afterChange = f.emulator.requests.length;
    expect((await f.chat(f.member, false)).tools).not.toContain(f.toolName);
    expect(f.fromMcp(afterChange)).toEqual([]);
  });

  test("the routine worker uses the creator's credential even if the host has opted in", async () => {
    const f = await fixture({ durable: true });
    expect((await f.grantMcp(f.member)).status).toBe(204);
    expect((await f.call(owner, "PATCH", f.path, { shareOwnerCredential: true })).status).toBe(200);
    expect((await f.connect(f.member, MEMBER_TOKEN)).status).toBe(204);
    expect((await f.grantMcp(f.other)).status).toBe(204);
    expect((await f.connect(f.other, OTHER_TOKEN)).status).toBe(204);
    const created = await f.call(f.member, "POST", "/api/routines", {
      botId: f.bot.id, name: "Routine", cron: "0 9 * * *", timezone: "UTC", prompt: "Look up a record",
    });
    expect(created.status).toBe(201);
    const { schedule } = ScheduleResponseSchema.parse(await created.json());
    const scheduledFor = new Date(schedule.nextRunAt!);
    await offerDueSchedule(db(), { userId: f.member, routineId: schedule.id, scheduledFor, now: scheduledFor, durable: true,
      minIntervalMs: 300_000, next: nextRoutineRun });
    const [fire] = await db().select().from(scheduleFires).where(and(eq(scheduleFires.userId, f.member), eq(scheduleFires.scheduleId, schedule.id)));
    const scope = { userId: f.member, threadId: schedule.threadId, runId: fire!.runId! };
    const key = backgroundJobKey({ name: "run.continue", payload: scope });
    const [job] = await db().select().from(jobOutbox).where(and(eq(jobOutbox.userId, f.member), eq(jobOutbox.key, key)));
    const observed = f.prepareRun(true);
    await f.handlers["run.continue"](scope, { userId: f.member, key, revision: job!.revision });
    expect(observed.tools).toContain(f.toolName);
    expect(f.emulator.calls).toHaveLength(1);
    expect(f.fromMcp(0)).toEqual([MEMBER_TOKEN]);
    const trail = await db().select().from(auditEvents).where(and(eq(auditEvents.userId, f.member), eq(auditEvents.runId, scope.runId)));
    expect(trail).toEqual(expect.arrayContaining([expect.objectContaining({
      action: f.toolName, initiatorKind: "routine", target: expect.objectContaining({ serverId: f.server.id }),
    })]));
  });
});
