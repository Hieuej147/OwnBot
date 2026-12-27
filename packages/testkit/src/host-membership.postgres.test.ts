import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { FakeSandboxProvider } from "@ownbot/adapters";
import {
  ApprovalInboxSchema, BotResponseSchema, BotsResponseSchema, HostDeviceCreatedSchema, HostInviteCreatedSchema, HostSessionsResponseSchema,
  McpServersResponseSchema, ProviderIdSchema, ProvidersResponseSchema, SkillWriteResultSchema, ThreadResponseSchema, WorkspaceProvidersSchema,
  type BotAccessLevel, type ProviderId,
} from "@ownbot/contracts";
import {
  auditEvents, claimBotComputer, claimHostOwner, claimIdleBotComputers, createBot, createCliApproval, createMcpServer, createRun, createThread, events, getBotComputer,
  getThreadForUser, hasMemberProvider, hasSharedCliAccess, hostDeviceKeys, hostInvitations, insertAuditEvent, insertPolicyRule, listGrantedMcpServers,
  markSessionWorkspacePending, startBootedBotComputerSession, mcpMemberCredentials, messages, mobilePushTokens, putBotMcpGrant, recordBotComputer, releaseBotComputer, sessions, users,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { computerOwnerKey, createSandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { asUser, createAgentHarness, postRun, readSseEvents, runBody, scriptedRuntime, signInAs, type AgentHarness } from "./harness.ts";

const shareable: readonly ProviderId[] = ["claude", "codex", "opencode", "antigravity", "copilot", "pi", "inception", "deepseek", "openrouter"];
const memberProvidersPath = "/api/admin/member-providers";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("shared host access", () => {
  const runtime = scriptedRuntime();
  let scratch: ScratchDatabase;
  let harness: AgentHarness;
  let owner: string;
  let admin: string;
  let member: string;
  let botId: string;
  let hiddenId: string;
  let ownThread: string;
  let serverId: string;

  const memberEmail = "member@example.test";
  const call = (actor: string, method: string, path: string, body?: unknown) => harness.app.request(path, {
    method, headers: { ...asUser(actor), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const personPath = () => `/api/admin/people/${member}`;
  const botGrant = (id = botId) => `${personPath()}/access/bots/${id}`;
  const mcpGrant = () => `${personPath()}/access/mcp-servers/${serverId}`;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    const db = scratch.handle.db;
    await migrate(db, { migrationsFolder });
    harness = createAgentHarness({ database: scratch.handle, runtime: runtime.runtime });
    const candidates = await db.insert(users).values([{ email: "first@example.test" }, { email: "second@example.test" }]).returning();
    const claims = await Promise.all(candidates.map(({ id }) => claimHostOwner(db, id)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    owner = candidates[claims.indexOf(true)]!.id;
    await signInAs(db, owner, "owner");
    const [manager, candidate] = await db.insert(users).values([
      { email: "admin@example.test" }, { email: memberEmail, emailVerified: true },
    ]).returning();
    admin = manager!.id;
    member = candidate!.id;
    await signInAs(db, admin, "admin");
    await signInAs(db, member, null);
    botId = (await createBot(db, { userId: owner, name: "Shared" })).id;
    hiddenId = (await createBot(db, { userId: admin, name: "Hidden" })).id;
    ownThread = (await createThread(db, { userId: owner, botId })).id;
    const server = await createMcpServer(db, {
      userId: admin, name: "Shared MCP", slug: "shared", transport: "streamable_http",
      endpoint: "https://mcp.example.test/", enabled: true, secretId: null, secretHeader: null,
    });
    if (server.status !== "created") throw new Error("Cannot create MCP test fixture");
    serverId = server.server.id;
    expect((await putBotMcpGrant(db, { actorId: owner, userId: owner, botId, serverId, allowAllTools: true, allowedTools: [] })).status).toBe("ok");
  });

  afterAll(async () => {
    await harness?.close();
    await scratch?.drop();
  });

  test("requires a fresh, single-use invitation for a verified identity", async () => {
    expect((await call(member, "GET", "/api/me")).status).toBe(403);
    const issue = async () => {
      const response = await call(owner, "POST", "/api/admin/invitations", { email: memberEmail, role: "member" });
      expect(response.status).toBe(201);
      return HostInviteCreatedSchema.parse(await response.json());
    };
    const expired = await issue();
    await harness.db.update(hostInvitations).set({ expiresAt: new Date(0) }).where(eq(hostInvitations.id, expired.id));
    expect((await call(member, "POST", "/api/invitations/accept", { code: expired.code })).status).toBe(404);
    const revoked = await issue();
    expect((await call(owner, "DELETE", `/api/admin/invitations/${revoked.id}`)).status).toBe(204);
    expect((await call(member, "POST", "/api/invitations/accept", { code: revoked.code })).status).toBe(404);
    const valid = await issue();
    const row = await harness.db.query.hostInvitations.findFirst({ where: eq(hostInvitations.id, valid.id) });
    expect(row?.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(valid.code);
    expect((await call(member, "POST", "/api/invitations/accept", { code: valid.code })).status).toBe(204);
    expect((await call(member, "POST", "/api/invitations/accept", { code: valid.code })).status).toBe(404);
    expect(await (await call(member, "GET", "/api/me")).json()).toMatchObject({ user: { id: member, role: "member" } });
  });

  test("only the owner can create or revoke an admin invitation", async () => {
    const body = { email: "next-admin@example.test", role: "admin" };
    const path = "/api/admin/invitations";
    const created = await call(owner, "POST", path, body);
    expect(created.status).toBe(201);
    const invite = HostInviteCreatedSchema.parse(await created.json());
    expect((await call(admin, "DELETE", `${path}/${invite.id}`)).status).toBe(403);
    const pending = await harness.db.query.hostInvitations.findFirst({ where: eq(hostInvitations.id, invite.id) });
    expect(pending?.revokedAt).toBeNull();
    expect((await call(admin, "POST", path, body)).status).toBe(403);
    expect((await call(owner, "DELETE", `${path}/${invite.id}`)).status).toBe(204);

    const memberInvite = await call(admin, "POST", path, { ...body, role: "member" });
    expect(memberInvite.status).toBe(201);
    const invitedMember = HostInviteCreatedSchema.parse(await memberInvite.json());
    expect((await call(admin, "DELETE", `${path}/${invitedMember.id}`)).status).toBe(204);
  });

  test("members are refused on every administrative route", async () => {
    const id = crypto.randomUUID();
    const endpoints = [
      ["GET", "/api/admin/people"], ["GET", "/api/admin/sign-in-activity"],
      ["PUT", `${personPath()}/role`], ["POST", `${personPath()}/revoke`], ["POST", `${personPath()}/restore`],
      ["GET", "/api/admin/invitations"], ["POST", "/api/admin/invitations"], ["DELETE", `/api/admin/invitations/${id}`],
      ["GET", `${personPath()}/access`], ["PUT", botGrant()], ["DELETE", botGrant()],
      ["PUT", mcpGrant()], ["DELETE", mcpGrant()], ["GET", `${personPath()}/sessions`],
      ["DELETE", `${personPath()}/sessions/browser/${id}`],
      ["GET", "/api/admin/boundaries"], ["PUT", "/api/admin/boundaries/mode"],
      ["POST", "/api/admin/boundaries/rules"], ["DELETE", `/api/admin/boundaries/rules/${id}`],
      ["POST", "/api/admin/boundaries/dry-run"],
      ["GET", "/api/admin/approvals"], ["PATCH", "/api/admin/approvals/settings"], ["POST", "/api/admin/approvals/rules"],
      ["PATCH", `/api/admin/approvals/rules/${id}`], ["DELETE", `/api/admin/approvals/rules/${id}`],
      ["GET", "/api/admin/audit"], ["GET", "/api/admin/audit/export"],
      ["GET", "/api/provider-settings"], ["GET", "/api/provider-settings/claude/models"], ["POST", "/api/provider-settings/claude"],
    ] as const;
    for (const [method, path] of endpoints) {
      const response = await call(member, method, path);
      expect(response.status, `${method} ${path}`).toBe(404);
    }
  });

  test("host management and private thread access use different roles and scopes", async () => {
    for (const manager of [owner, admin]) {
      expect((await call(manager, "GET", "/api/admin/people")).status).toBe(200);
    }
    const missing = crypto.randomUUID();
    for (const actor of [admin, member]) {
      for (const id of [ownThread, missing, "invalid"]) {
        const response = await call(actor, "GET", `/api/threads/${id}/messages`);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "not_found" });
      }
    }
    expect((await call(owner, "GET", `/api/threads/${ownThread}/messages`)).status).toBe(200);
  });

  test("requires both grants for MCP and preserves each actor's private chat history", async () => {
    const db = harness.db;
    const listBots = async () => BotsResponseSchema.parse(await (await call(member, "GET", "/api/bots")).json()).bots;
    expect(await listBots()).toEqual([]);
    expect((await call(member, "GET", `/api/bots/${botId}`)).status).toBe(404);
    expect((await call(member, "GET", `/api/mcp-servers/${serverId}`)).status).toBe(404);
    expect((await call(admin, "PUT", botGrant(), {})).status).toBe(204);
    expect((await listBots()).map(({ id }) => id)).toEqual([botId]);
    expect((await call(member, "GET", `/api/bots/${hiddenId}`)).status).toBe(404);
    expect((await call(member, "PATCH", `/api/bots/${botId}`, { name: "Unauthorized" })).status).toBe(403);
    expect((await call(member, "GET", `/api/threads/${ownThread}/messages`)).status).toBe(404);
    expect(await listGrantedMcpServers(db, { userId: member, botId })).toEqual([]);

    expect((await call(admin, "PUT", mcpGrant(), {})).status).toBe(204);
    const visible = McpServersResponseSchema.parse(await (await call(member, "GET", "/api/mcp-servers")).json());
    expect(visible.servers).toMatchObject([{ id: serverId, endpoint: "", secretId: null }]);
    expect((await listGrantedMcpServers(db, { userId: member, botId })).map(({ id }) => id)).toEqual([serverId]);
    expect((await call(member, "POST", `/api/mcp-servers/${serverId}/test`)).status).toBe(404);
    expect((await call(admin, "DELETE", mcpGrant())).status).toBe(204);
    expect(await listGrantedMcpServers(db, { userId: member, botId })).toEqual([]);

    const created = await call(member, "POST", `/api/bots/${botId}/threads`, { title: "Member thread" });
    expect(created.status).toBe(201);
    const { thread } = ThreadResponseSchema.parse(await created.json());
    await insertPolicyRule(db, { userId: member, effect: "allow", match: { tools: ["get_current_time"] } });
    runtime.next(async (input, emit) => {
      const scope = { runId: input.runId, threadId: input.threadId };
      await emit({ type: "run.started", payload: scope });
      await input.tools!.refuseUnknownTool("unavailable_tool", "member-tool-call");
      await emit({ type: "run.completed", payload: scope });
    });
    const run = await postRun(harness.app, {
      userId: member, botId, body: runBody({ threadId: thread.id, messages: [{ id: "msg", role: "user", content: "Hello" }] }),
    });
    expect((await readSseEvents(run)).some(({ type }) => type === "RUN_FINISHED")).toBe(true);
    const stored = await db.select({ type: events.type }).from(events).where(eq(events.threadId, thread.id)).orderBy(events.seq);
    const started = stored.findIndex(({ type }) => type === "RUN_STARTED");
    expect(started).toBeGreaterThanOrEqual(0);
    expect(stored.findIndex(({ type }) => type === "RUN_FINISHED")).toBeGreaterThan(started);
    expect((await call(owner, "GET", `/api/threads/${thread.id}/messages`)).status).toBe(404);
    expect((await call(member, "GET", `/api/threads/${thread.id}/messages`)).status).toBe(200);

    expect((await call(owner, "DELETE", botGrant())).status).toBe(204);
    expect(await listBots()).toEqual([]);
    expect((await call(member, "GET", `/api/threads/${thread.id}/messages`)).status).toBe(404);
    const trail = await db.select().from(auditEvents).where(eq(auditEvents.userId, member));
    expect(trail).toEqual(expect.arrayContaining([expect.objectContaining({
      eventType: "person.invitation_accepted", userId: member, target: expect.objectContaining({ personId: member }),
    }), expect.objectContaining({
      eventType: "action.decided", userId: member, botId, threadId: thread.id, toolCallId: "member-tool-call",
    })]));
  });

  const matrix = (["owner", "admin", "member"] as const).flatMap((role) =>
    (["none", "chat", "manage"] satisfies BotAccessLevel[]).map((level) => ({ role, level })));

  test.each(matrix)("$role with a member grant of $level has the expected bot permissions", async ({ role, level }) => {
    const actor = { owner, admin, member }[role];
    const bot = await createBot(harness.db, { userId: owner, name: "Matrix", instructions: "Configuration" });
    const path = `/api/bots/${bot.id}`;
    if (level !== "none") expect((await call(owner, "PUT", botGrant(bot.id), { level })).status).toBe(204);

    const visible = role !== "member" || level !== "none";
    const editable = role !== "member" || level === "manage";
    const read = await call(actor, "GET", path);
    expect(read.status).toBe(visible ? 200 : 404);
    if (visible) {
      expect(BotResponseSchema.parse(await read.json()).bot).toMatchObject({
        accessLevel: editable ? "manage" : "chat", instructions: editable ? bot.instructions : "",
      });
    } else {
      expect(await read.json()).toEqual({ error: "not_found" });
    }
    const roster = BotsResponseSchema.parse(await (await call(actor, "GET", "/api/bots")).json()).bots;
    expect(roster.some(({ id }) => id === bot.id)).toBe(visible);
    const thread = await call(actor, "POST", `${path}/threads`, { title: "Matrix thread" });
    expect(thread.status).toBe(visible ? 201 : 404);
    const threadId = visible ? ThreadResponseSchema.parse(await thread.json()).thread.id : crypto.randomUUID();
    if (visible) runtime.next(async (input, emit) => {
      const scope = { runId: input.runId, threadId: input.threadId };
      await emit({ type: "run.started", payload: scope });
      await emit({ type: "run.completed", payload: scope });
    });
    const run = await postRun(harness.app, { userId: actor, botId: bot.id, body: runBody({ threadId, messages: [{ id: "matrix-message", role: "user", content: "Hello" }] }) });
    expect(run.status).toBe(visible ? 200 : 404);
    if (visible) expect((await readSseEvents(run)).at(-1)?.type).toBe("RUN_FINISHED");
    const edited = await call(actor, "PATCH", path, { instructions: "Revised" });
    expect(edited.status).toBe(editable ? 200 : visible ? 403 : 404);
    if (editable) expect(BotResponseSchema.parse(await edited.json()).bot.instructions).toBe("Revised");
    expect((await call(actor, "DELETE", path)).status).toBe(role !== "member" ? 204 : visible ? 403 : 404);
  });

  test("member and admin workspaces can configure any CLI provider and conceal private bots", async () => {
    const other = crypto.randomUUID();
    await harness.db.insert(users).values({ id: other, email: "other-member@example.test" });
    await signInAs(harness.db, other, "member");
    const providers = "/api/admin/member-providers";
    const terms = { acknowledgeProviderTerms: true };
    expect((await call(admin, "PUT", `${providers}/claude`, terms)).status).toBe(403);
    expect((await call(owner, "PUT", `${providers}/claude`, {})).status).toBe(409);
    expect((await call(owner, "PUT", `${providers}/cursor`, terms)).status).toBe(409);
    expect((await call(owner, "PUT", `${providers}/claude`, terms)).status).toBe(204);
    const catalog = WorkspaceProvidersSchema.parse(await (await call(member, "GET", "/api/me/providers")).json()).providers;
    expect(catalog.map(({ id }) => id)).toEqual(ProviderIdSchema.options);
    expect(catalog.find(({ id }) => id === "claude")?.access).toBe("unavailable");
    expect(catalog.find(({ id }) => id === "cursor")?.access).toBe("unavailable");
    expect((await call(member, "POST", "/api/bots", { name: "Remote", runtime: { kind: "agui_remote", endpointUrl: "https://example.test" } })).status).toBe(403);
    for (const actor of [member, admin]) {
      const skillResponse = await call(actor, "POST", "/api/skills", {
        slug: "workspace-notes", source: "paste",
        content: "---\nname: workspace-notes\ndescription: Summarize workspace notes.\n---\n\nSummarize the notes provided.",
      });
      expect(skillResponse.status).toBe(201);
      const { id: skillId } = SkillWriteResultSchema.parse(await skillResponse.json());
      const created = await call(actor, "POST", "/api/bots", {
        name: "Private bot", runtime: { kind: "cli", provider: "cursor" }, skillIds: [skillId],
      });
      expect(created.status).toBe(201);
      const { bot } = BotResponseSchema.parse(await created.json());
      expect(bot).toMatchObject({ accessLevel: "manage", memberPrivate: true, workspaceOwned: true });
      const path = `/api/bots/${bot.id}`;
      expect((await call(actor, "GET", `${path}/skills`)).status).toBe(200);
      expect((await call(actor, "GET", `${path}/sandbox/egress`)).status).toBe(200);
      expect((await call(actor, "PATCH", path, { runtime: { kind: "cli", provider: "claude" } })).status).toBe(200);
      expect(await hasSharedCliAccess(harness.db, { userId: actor, botId: bot.id })).toBe(true);
      for (const outsider of [member, owner, admin, other].filter((id) => id !== actor)) {
        const roster = BotsResponseSchema.parse(await (await call(outsider, "GET", "/api/bots")).json()).bots;
        expect(roster.some(({ id }) => id === bot.id)).toBe(false);
        for (const suffix of ["", "/threads", "/skills", "/sandbox/egress"]) {
          const response = await call(outsider, "GET", path + suffix);
          expect(response.status).toBe(404);
          expect(await response.json()).toEqual({ error: "not_found" });
        }
        expect((await call(outsider, "DELETE", path)).status).toBe(404);
        const skill = await call(outsider, "GET", `/api/skills/${skillId}`);
        expect(skill.status).toBe(404);
        expect(await skill.json()).toEqual({ error: "not_found" });
      }
      expect((await call(owner, "PUT", `/api/admin/people/${other}/access/bots/${bot.id}`, { level: "manage", ...terms })).status).toBe(404);
      expect((await call(actor, "DELETE", path)).status).toBe(204);
    }
    expect((await call(owner, "DELETE", `${providers}/claude`)).status).toBe(204);
  });

  test("a shared bot keeps approvals, events and workspaces scoped to each actor", async () => {
    const db = harness.db;
    const bot = await createBot(db, { userId: owner, name: "Shared approvals" });
    expect((await call(owner, "PUT", botGrant(bot.id), { level: "chat" })).status).toBe(204);
    async function pending(userId: string) {
      const thread = await createThread(db, { userId, botId: bot.id });
      const run = await createRun(db, { threadId: thread.id, status: "running" });
      const scope = { userId, botId: bot.id, threadId: thread.id, runId: run.id, toolCallId: "rename" };
      const anchor = await db.insert(messages).values({ id: "anchor", threadId: thread.id, role: "assistant", content: { text: "Approve?" } }).returning();
      const decided = await insertAuditEvent(db, {
        ...scope, eventType: "action.decided", initiatorKind: "person", action: "rename_thread", intent: "write",
        target: {}, decision: "ask", decisionSource: "rule", carriedOut: false,
      });
      return db.transaction((tx) => createCliApproval(tx, {
        ...scope, tool: "rename_thread", intent: "write", anchorMessageId: anchor[0]!.id,
        decidedAuditId: decided.id, argsFingerprint: "a".repeat(64), expiresAt: new Date(Date.now() + 60_000),
      }));
    }
    const memberItem = await pending(member);
    const ownerItem = await pending(owner);
    const inbox = async (actor: string) => ApprovalInboxSchema.parse(await (await call(actor, "GET", "/api/approvals/inbox")).json()).items;
    const answer = (actor: string, id: string) => call(actor, "POST", `/api/approvals/inbox/${id}/answer`, { approved: true });
    expect((await inbox(member)).map(({ interruptId }) => interruptId)).toEqual([memberItem.id]);
    expect((await answer(member, ownerItem.id)).status).toBe(404);
    expect((await answer(owner, memberItem.id)).status).toBe(404);
    expect((await call(owner, "GET", `/api/threads/${memberItem.threadId}/events`)).status).toBe(404);
    expect((await postRun(harness.app, { userId: member, botId: bot.id, body: runBody({ threadId: ownerItem.threadId, messages: [] }) })).status).toBe(404);
    expect((await call(member, "POST", `/api/threads/${ownerItem.threadId}/runs/${ownerItem.runId}/stop`)).status).toBe(404);
    expect((await call(owner, "DELETE", botGrant(bot.id))).status).toBe(204);
    expect(await inbox(member)).toEqual([]);
    expect((await answer(member, memberItem.id)).status).toBe(404);
    expect((await call(owner, "PUT", botGrant(bot.id), { level: "chat" })).status).toBe(204);
    expect((await answer(member, memberItem.id)).status).toBe(202);
    expect((await inbox(owner)).map(({ interruptId }) => interruptId)).toEqual([ownerItem.id]);

    const scopes = [owner, member].map((userId) => ({ userId, botId: bot.id }));
    for (const scope of scopes) {
      expect(await claimBotComputer(db, { ...scope, owner: crypto.randomUUID(), providerKind: "fake", leaseMs: 60_000 }))
        .toMatchObject({ row: { ...scope, generation: 1 } });
    }
    const [ownerComputer, memberComputer] = await Promise.all(scopes.map((scope) => getBotComputer(db, scope)));
    expect(ownerComputer!.id).not.toBe(memberComputer!.id);
    expect(computerOwnerKey("test", owner, bot.id)).not.toBe(computerOwnerKey("test", member, bot.id));
  });

  test.each(shareable)("%s requires an acknowledged owner grant on shared bots", async (provider) => {
    const bot = await createBot(harness.db, { userId: owner, name: `Shared ${provider}`, provider });
    const access = { userId: member, botId: bot.id };
    expect(await hasSharedCliAccess(harness.db, access)).toBe(false);
    expect((await call(admin, "PUT", botGrant(bot.id), { acknowledgeProviderTerms: true })).status).toBe(403);
    const missing = await call(owner, "PUT", botGrant(bot.id), {});
    expect(missing.status).toBe(409);
    expect(await missing.json()).toEqual({ error: "provider_terms_required" });
    expect((await call(owner, "PUT", botGrant(bot.id), { acknowledgeProviderTerms: true })).status).toBe(204);
    expect(await hasSharedCliAccess(harness.db, access)).toBe(false);
    const path = `${memberProvidersPath}/${provider}`;
    expect((await call(owner, "PUT", path, { acknowledgeProviderTerms: true })).status).toBe(204);
    expect(await hasSharedCliAccess(harness.db, access)).toBe(true);
    expect((await call(owner, "DELETE", path)).status).toBe(204);
    expect((await call(owner, "PATCH", `/api/bots/${bot.id}`, { runtime: { kind: "cli", provider: "cursor" } })).status).toBe(200);
    expect(await hasSharedCliAccess(harness.db, access)).toBe(false);
    expect((await call(member, "GET", `/api/bots/${bot.id}`)).status).toBe(404);
  });

  test.each(shareable)("%s controls the Team catalog while gateway-disabled workspaces cannot use the key", async (provider) => {
    const path = `${memberProvidersPath}/${provider}`;
    const terms = { acknowledgeProviderTerms: true };
    const create = () => call(member, "POST", "/api/bots", {
      name: `Private ${provider}`, runtime: { kind: "cli", provider },
    });
    const catalog = async () => ProvidersResponseSchema.parse(await (await call(member, "GET", "/api/providers")).json()).providers;
    expect(await hasMemberProvider(harness.db, provider)).toBe(false);
    expect(await catalog()).toEqual([]);
    const created = await create();
    expect(created.status).toBe(201);
    const { bot } = BotResponseSchema.parse(await created.json());
    expect((await call(admin, "PUT", path, terms)).status).toBe(403);
    expect((await call(owner, "PUT", path, {})).status).toBe(409);
    expect((await call(owner, "PUT", path, terms)).status).toBe(204);
    try {
      expect(await hasMemberProvider(harness.db, provider)).toBe(true);
      expect(await catalog()).toMatchObject([{ id: provider }]);
      const scope = { userId: member, botId: bot.id };
      expect(await hasSharedCliAccess(harness.db, scope)).toBe(true);
      const workspace = WorkspaceProvidersSchema.parse(await (await call(member, "GET", "/api/me/providers")).json());
      expect(workspace.providers.find(({ id }) => id === provider)?.access).toBe("unavailable");
      expect((await call(owner, "DELETE", path)).status).toBe(204);
      expect(await hasSharedCliAccess(harness.db, scope)).toBe(false);
      expect(await hasMemberProvider(harness.db, provider)).toBe(false);
      expect(await catalog()).toEqual([]);
    } finally {
      await call(owner, "DELETE", path);
    }
  });

  test.each(ProviderIdSchema.options.filter((id) => !shareable.includes(id)))("%s cannot be shared", async (provider) => {
    const terms = { acknowledgeProviderTerms: true };
    const response = await call(owner, "PUT", `${memberProvidersPath}/${provider}`, terms);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "unsupported_shared_provider" });
    const bot = await createBot(harness.db, { userId: owner, name: `Private-only ${provider}`, provider });
    expect((await call(owner, "PUT", botGrant(bot.id), terms)).status).toBe(409);
    expect(await hasSharedCliAccess(harness.db, { userId: member, botId: bot.id })).toBe(false);
  });

  test("Team provisioning separates member storage and revocation invalidates the member's warm generation", async () => {
    const db = harness.db;
    const bot = await createBot(db, { userId: owner, name: "Team computer grant" });
    const scope = { userId: member, botId: bot.id };
    const ownerScope = { userId: owner, botId: bot.id };
    const provider = new FakeSandboxProvider();
    const provision = vi.spyOn(provider, "provision");
    const lifecycle = createSandboxLifecycle({ db, provider, deployment: "test", egressCeiling: new Set(), computerMode: "team" });
    await expect(lifecycle.start(scope, "start")).rejects.toThrow("the bot is gone");
    expect(await getBotComputer(db, scope)).toBeUndefined();
    expect((await call(owner, "PUT", botGrant(bot.id), { level: "chat" })).status).toBe(204);
    await lifecycle.start(ownerScope, "start");
    await lifecycle.start(scope, "start");
    const [ownerRequest, memberRequest] = provision.mock.calls.map(([request]) => request);
    expect(ownerRequest).toMatchObject({ teamKey: expect.any(String), teamShared: true });
    expect(memberRequest).toMatchObject({ sharedWorkspace: true });
    expect(memberRequest).not.toHaveProperty("teamShared");
    const ownerRuntime = await getBotComputer(db, ownerScope);
    const memberRuntime = await getBotComputer(db, scope);
    expect(memberRuntime).toMatchObject({ ...scope, state: "running", generation: 1, dirty: false });
    expect(memberRuntime?.providerRef).not.toBe(ownerRuntime?.providerRef);

    expect((await call(owner, "DELETE", botGrant(bot.id))).status).toBe(204);
    await expect(lifecycle.start(scope, "wake")).rejects.toThrow("the bot is gone");
    expect(provision).toHaveBeenCalledTimes(2);
    expect(await getBotComputer(db, scope)).toMatchObject({ generation: 1, dirty: true });
    expect(await getBotComputer(db, ownerScope)).toEqual(ownerRuntime);

    expect((await call(owner, "PUT", botGrant(bot.id), { level: "chat" })).status).toBe(204);
    // The revoked runtime is removed before a restored grant may start a new one.
    await expect(lifecycle.start(scope, "wake")).rejects.toThrow("busy");
    expect(await lifecycle.reapIdle(new AbortController().signal)).toBe(1);
    await lifecycle.start(scope, "wake");
    expect(provision.mock.calls[2]?.[0]).toMatchObject({ generation: 2, sharedWorkspace: true });
    await lifecycle.stop(scope);
    await lifecycle.stop(ownerScope);
  });

  test("an exit report claims only the matching actor runtime and respects a live lease", async () => {
    const db = harness.db;
    const bot = await createBot(db, { userId: owner, name: "Team crash fence" });
    expect((await call(owner, "PUT", botGrant(bot.id), { level: "chat" })).status).toBe(204);
    const timestamp = new Date();
    const provision = async (userId: string, providerRef: string) => {
      const scope = { userId, botId: bot.id, owner: crypto.randomUUID(), providerKind: "docker" as const, leaseMs: 60_000, now: timestamp, teamAccess: true as const };
      const claim = await claimBotComputer(db, scope);
      if (typeof claim === "string") throw new Error("Actor must have a claim");
      await recordBotComputer(db, { ...scope, fence: claim.fence, state: "running", providerRef, now: timestamp, used: true });
      return { ...scope, fence: claim.fence, generation: claim.row.generation, providerRef };
    };
    const a = await provision(owner, "owner-computer");
    const b = await provision(member, "member-computer");
    const sweep = (generation: number) => claimIdleBotComputers(db, {
      owner: crypto.randomUUID(), idleBefore: new Date(0), now: timestamp, leaseMs: 60_000, limit: 50,
      exited: [{ botId: bot.id, providerRef: b.providerRef, generation }],
    });
    expect((await sweep(b.generation)).some(({ row }) => row.botId === bot.id)).toBe(false);
    await releaseBotComputer(db, b);
    expect((await sweep(b.generation + 1)).some(({ row }) => row.botId === bot.id)).toBe(false);
    const [cleanup] = (await sweep(b.generation)).filter(({ row }) => row.botId === bot.id);
    expect(cleanup).toMatchObject({ fence: b.fence + 1, row: { userId: member, providerRef: b.providerRef } });
    expect(await recordBotComputer(db, { ...b, state: "stopped" })).toBe(false);
    expect(await getBotComputer(db, a)).toMatchObject({ userId: owner, fence: a.fence, state: "running" });
    await releaseBotComputer(db, { ...a, stopped: true });
    await releaseBotComputer(db, { userId: member, botId: bot.id, owner: cleanup!.owner, fence: cleanup!.fence, stopped: true });
  });

  test("authenticates by device key without a cookie and revokes browser and device sessions independently", async () => {
    const issued = await call(member, "POST", "/api/me/devices", { name: "Test phone" });
    expect(issued.status).toBe(201);
    const device = HostDeviceCreatedSchema.parse(await issued.json());
    expect(issued.headers.get("cache-control")).toBe("no-store");
    const row = await harness.db.query.hostDeviceKeys.findFirst({ where: eq(hostDeviceKeys.id, device.id) });
    expect(row?.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(device.key);
    const bearer = { Authorization: `Bearer ${device.key}`, "content-type": "application/json" };
    const request = (method: string, path: string, body?: unknown) => harness.app.request(path, {
      method, headers: bearer, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect((await request("GET", "/api/me")).status).toBe(200);
    expect((await request("PUT", "/api/me/timezone", { timezone: "UTC" })).status).toBe(200);
    const privateBot = await createBot(harness.db, { userId: member, name: "Native client fixture", memberPrivate: true });
    const personalThread = await createThread(harness.db, { userId: member, botId: privateBot.id });
    const stream = await request("GET", `/api/threads/${personalThread.id}/events`);
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    expect(await stream.text()).toContain("MESSAGES_SNAPSHOT");
    expect((await request("POST", "/api/me/devices", { name: "Other" })).status).toBe(403);
    const pushPath = "/api/me/devices/current/push-token";
    const push = { token: "ExponentPushToken[membership-fixture]" };
    expect(await (await request("GET", pushPath)).json()).toEqual({ enabled: false, registrationId: null });
    expect((await request("PUT", pushPath, push)).status).toBe(404);
    vi.stubEnv("OWNBOT_MOBILE_PUSH_ENABLED", "true");
    try {
      expect((await call(member, "PUT", pushPath, push)).status).toBe(404);
      expect((await request("PUT", pushPath, { token: "not-a-token" })).status).toBe(400);
      const registered = await request("PUT", pushPath, push);
      expect(registered.status).toBe(200);
      const { registrationId } = await registered.json() as { registrationId: string };
      expect(await (await request("GET", pushPath)).json()).toEqual({ enabled: true, registrationId });
      const settings = `${pushPath}/${registrationId}/settings`;
      const defaults = { messages: true, attention: true, routines: true };
      const read = await request("GET", settings);
      expect(read.headers.get("cache-control")).toBe("no-store");
      expect(await read.json()).toEqual(defaults);
      const changed = await request("PATCH", settings, { attention: false });
      expect(changed.status).toBe(200);
      expect(await changed.json()).toEqual({ ...defaults, attention: false });
      expect(await (await request("GET", settings)).json()).toEqual({ ...defaults, attention: false });
      for (const invalid of [{}, { attention: "false" }, { messages: true, token: push.token }]) {
        expect((await request("PATCH", settings, invalid)).status).toBe(400);
      }
      for (const missing of [`${pushPath}/malformed/settings`, `${pushPath}/${crypto.randomUUID()}/settings`]) {
        const hidden = await request("PATCH", missing, {});
        expect(hidden.status).toBe(404);
        expect(await hidden.json()).toEqual({ error: "not_found" });
      }
      const browser = await call(member, "PATCH", settings, { messages: false });
      expect(browser.status).toBe(404);
      expect(await browser.json()).toEqual({ error: "not_found" });
      const issuedOther = await call(owner, "POST", "/api/me/devices", { name: "Other fixture phone" });
      const other = HostDeviceCreatedSchema.parse(await issuedOther.json());
      const forbidden = await harness.app.request(settings, { headers: { Authorization: `Bearer ${other.key}` } });
      expect(forbidden.status).toBe(404);
      expect(await forbidden.json()).toEqual({ error: "not_found" });
      const delivery = `${pushPath}/${registrationId}/delivery`;
      expect((await request("PATCH", delivery, { androidHeadless: "true" })).status).toBe(400);
      expect((await request("PATCH", delivery, { androidHeadless: true })).status).toBe(204);
      expect(await harness.db.query.mobilePushTokens.findFirst({ where: eq(mobilePushTokens.id, registrationId) }))
        .toMatchObject({ androidHeadless: true, attention: false });
      for (const hidden of [await call(member, "PATCH", delivery, {}), await request("PATCH", `${pushPath}/malformed/delivery`, {}),
        await request("PATCH", `${pushPath}/${crypto.randomUUID()}/delivery`, {}),
        await harness.app.request(delivery, { method: "PATCH", headers: { Authorization: `Bearer ${other.key}` } })]) {
        expect(hidden.status).toBe(404);
        expect(await hidden.json()).toEqual({ error: "not_found" });
      }
      expect((await call(owner, "DELETE", `/api/me/devices/${other.id}`)).status).toBe(204);
    } finally {
      vi.unstubAllEnvs();
    }
    const listed = await call(owner, "GET", `${personPath()}/sessions`);
    const { sessions } = HostSessionsResponseSchema.parse(await listed.json());
    expect(sessions.map(({ kind }) => kind).sort()).toEqual(["browser", "device"]);
    expect((await call(owner, "DELETE", `${personPath()}/sessions/device/${device.id}`)).status).toBe(204);
    expect(await harness.db.select().from(mobilePushTokens)).toEqual([]);
    expect((await request("GET", "/api/me")).status).toBe(401);
    expect((await call(member, "GET", "/api/me")).status).toBe(200);
    const browser = sessions.find(({ kind }) => kind === "browser")!;
    expect((await call(owner, "DELETE", `${personPath()}/sessions/browser/${browser.id}`)).status).toBe(204);
    expect((await call(member, "GET", "/api/me")).status).toBe(401);
  });

  test("leaving revokes sessions, MCP credentials and Team computer access while preserving history", async () => {
    const db = harness.db;
    await signInAs(db, member);
    const grant = await call(owner, "PUT", botGrant(), { level: "chat" });
    expect(grant.status).toBe(204);
    expect((await call(owner, "PUT", mcpGrant(), {})).status).toBe(204);
    const retained = await createThread(db, { userId: member, botId, title: "Retained history" });
    const credentials = [member, owner].map((userId) => ({
      userId, serverId, id: crypto.randomUUID(), ciphertext: "test-ciphertext", createdAt: null, lastUsedAt: null,
    }));
    await db.insert(mcpMemberCredentials).values(credentials);
    const scope = { userId: member, botId };
    const privateBot = await createBot(db, { userId: member, name: "Offboarding computer fixture", memberPrivate: true });
    const privateScope = { userId: member, botId: privateBot.id };
    const now = new Date();
    const claim = (target: typeof scope, teamAccess?: true) => claimBotComputer(db, {
      ...target, owner: crypto.randomUUID(), leaseMs: 60_000, providerKind: "docker", ownerStart: true, teamAccess, now,
    });
    const memberClaim = await claim(scope, true);
    if (typeof memberClaim === "string") throw new Error("Member must have a Team claim");
    const held = { ...scope, owner: memberClaim.owner, fence: memberClaim.fence, generation: memberClaim.row.generation, now };
    expect(await recordBotComputer(db, { ...held, state: "running", providerRef: "offboarded-member-container" })).toBe(true);
    const computerSession = await startBootedBotComputerSession(db, {
      ...scope, id: crypto.randomUUID(), providerKind: "docker", lane: "interactive", cliLimit: 3,
      claim: memberClaim, sessionCapacity: 3, teamAccess: true, leaseMs: 60_000, now,
    });
    if (!computerSession) throw new Error("Expected a member computer session");
    const device = HostDeviceCreatedSchema.parse(await (await call(member, "POST", "/api/me/devices", { name: "Phone" })).json());
    const bearer = { Authorization: `Bearer ${device.key}` };
    expect((await call(owner, "POST", "/api/me/leave")).status).toBe(403);
    expect((await harness.app.request("/api/me/leave", { method: "POST", headers: bearer })).status).toBe(204);
    expect((await harness.app.request("/api/me", { headers: bearer })).status).toBe(401);
    expect((await call(member, "GET", "/api/me")).status).toBe(401);
    expect((await call(owner, "GET", "/api/me")).status).toBe(200);
    expect(await db.select().from(mcpMemberCredentials).where(eq(mcpMemberCredentials.serverId, serverId))).toEqual([credentials[1]]);
    expect(await claim(scope, true)).toBe("not_found");
    expect(await getBotComputer(db, scope)).toMatchObject({ dirty: true, revocationPending: true, fence: held.fence, leaseOwner: null });
    expect(await markSessionWorkspacePending(db, computerSession, { ...scope, teamAccess: true, now })).toBe(false);
    expect(await claim(privateScope)).toBe("not_found");
    expect(await getBotComputer(db, privateScope)).toBeUndefined();
    expect((await call(owner, "POST", `${personPath()}/restore`)).status).toBe(204);
    expect((await call(member, "GET", "/api/me")).status).toBe(401);
    expect((await harness.app.request("/api/me", { headers: bearer })).status).toBe(401);
    await signInAs(harness.db, member);
    await harness.db.update(sessions).set({ authEpoch: 0 }).where(eq(sessions.userId, member));
    expect((await call(member, "GET", "/api/me")).status).toBe(401);
    await signInAs(harness.db, member);
    expect((await call(member, "GET", `/api/bots/${botId}`)).status).toBe(404);
    expect((await call(member, "GET", `/api/mcp-servers/${serverId}`)).status).toBe(404);
    expect(await claim(scope, true)).toBe("not_found");
    expect(await getThreadForUser(harness.db, { userId: member, threadId: retained.id })).toMatchObject({ title: "Retained history" });
    expect((await call(owner, "GET", `/api/threads/${retained.id}`)).status).toBe(404);
  });
});
