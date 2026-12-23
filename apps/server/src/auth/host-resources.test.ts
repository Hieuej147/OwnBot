import { AuthConfigResponseSchema } from "@ownbot/contracts";
import type { Db } from "@ownbot/db";
import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import { createApp } from "../app.ts";
import { actorRoutes, publicAuthRoutes, trustedOriginOnly, type AppAuth } from "./app-auth.ts";
import { guardHostResources, MEMBER_ROUTES } from "./host-resources.ts";
import { mapHttpError } from "../http/errors.ts";
import { threadRoutes } from "../routes/threads.ts";
import { memberExitRoutes } from "../routes/people.ts";
import type { PeopleService } from "../services/people.ts";
import { ThreadError, type ThreadService } from "../services/threads.ts";

const db = {} as Db;

test("auth config advertises the desktop routes and still accepts older server payloads", async () => {
  const app = publicAuthRoutes({ mode: "single_user", trustedOrigins: ["http://localhost:3000"] }, db, () => {});
  const reply = await app.request("/auth-config");
  expect(reply.status).toBe(200);
  expect(AuthConfigResponseSchema.parse(await reply.json())).toEqual({
    mode: "single_user", desktop: { webSession: true, computers: true },
  });
  expect(AuthConfigResponseSchema.parse({ mode: "single_user" })).toEqual({ mode: "single_user" });
});

test("a member can leave only as their authenticated actor", async () => {
  const leave = vi.fn(async () => {});
  const app = new Hono();
  app.use("/api/*", async (c, next) => {
    c.set("actorId", "member");
    c.set("hostMember", true);
    await next();
  });
  app.use("/api/*", guardHostResources(db));
  app.route("/api/me", memberExitRoutes({ leave } as unknown as PeopleService));
  const response = await app.request("/api/me/leave", { method: "POST", body: JSON.stringify({ userId: "other" }) });
  expect(response.status).toBe(204);
  expect(leave).toHaveBeenCalledExactlyOnceWith("member");
});

test("members can read and submit actions on their own surfaces", async () => {
  const threadId = crypto.randomUUID();
  const surfaceId = crypto.randomUUID();
  const body = { surfaceId, revision: 1 };
  const surface = vi.fn(async (userId: string, thread: string, id: string) => {
    if (userId !== "owner" || thread !== threadId || id !== surfaceId) throw new ThreadError("not_found");
    return body;
  });
  const requireActionSurface = vi.fn(async (scope: { userId: string; threadId: string; surfaceId: string }) => {
    if (scope.userId !== "owner" || scope.threadId !== threadId || scope.surfaceId !== surfaceId) throw new ThreadError("not_found");
  });
  const runId = crypto.randomUUID();
  const submitSurfaceAction = vi.fn(async () => ({ runId }));
  const bot = { id: crypto.randomUUID() };
  const scopedDb = { select: () => ({ from: () => ({ where: () => Object.assign(Promise.resolve([bot]), {
    limit: async () => [{ botId: bot.id }],
  }) }) }) } as unknown as Db;
  const app = new Hono();
  app.use("/api/*", async (c, next) => {
    c.set("actorId", c.req.header("authorization") ?? "anonymous");
    c.set("hostMember", true);
    await next();
  });
  app.use("/api/*", guardHostResources(scopedDb));
  app.onError((error, c) => {
    const mapped = mapHttpError(error);
    if (mapped?.kind !== "json") throw error;
    return c.json(mapped.body, mapped.status);
  });
  app.route("/api/threads", threadRoutes({ surface, requireActionSurface, submitSurfaceAction } as unknown as ThreadService));
  const path = (thread: string, id: string) => `/api/threads/${thread}/surfaces/${id}`;
  const get = (thread: string, id: string, authorization = "owner") => app.request(path(thread, id), { headers: { authorization } });
  const found = await get(threadId.toUpperCase(), surfaceId.toUpperCase());
  expect(found.status).toBe(200);
  expect(await found.json()).toEqual(body);
  expect(found.headers.get("cache-control")).toBe("private, no-store");
  for (const denied of [await get(threadId, surfaceId, "other"), await get(crypto.randomUUID(), surfaceId),
    await get(threadId, crypto.randomUUID()), await get(threadId, "invalid"), await get("invalid", surfaceId)]) {
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual({ error: "not_found" });
    expect(denied.headers.get("cache-control")).toBeNull();
  }
  expect(surface).toHaveBeenCalledTimes(4);
  const post = (authorization: string) => app.request(`${path(threadId, surfaceId)}/actions`, {
    method: "POST", headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify({ revision: 1, componentId: "submit", actionId: "submit", values: {}, idempotencyKey: crypto.randomUUID() }),
  });
  expect((await post("other")).status).toBe(404);
  const accepted = await post("owner");
  expect(accepted.status).toBe(202);
  expect(await accepted.json()).toEqual({ runId });
  expect(submitSurfaceAction).toHaveBeenCalledTimes(1);
});

test("a newly registered API route is hidden from members", async () => {
  const app = new Hono();
  app.use("/api/*", async (c, next) => {
    c.set("hostMember", true);
    await next();
  });
  app.use("/api/*", guardHostResources(db));
  app.onError((error, c) => c.json({ error: error.message }, 404));
  app.get("/api/new-host-setting", (c) => c.text("host setting"));
  const response = await app.request("/api/new-host-setting");
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "not_found" });
});

test("an allowed member path permits only its listed methods", async () => {
  const app = new Hono();
  app.use("/api/*", async (c, next) => {
    c.set("hostMember", true);
    await next();
  });
  app.use("/api/*", guardHostResources(db));
  app.onError((error, c) => c.json({ error: error.message }, 404));
  app.get("/api/me", (c) => c.text("actor"));
  app.patch("/api/me", (c) => c.text("new setting"));

  expect((await app.request("/api/me")).status).toBe(200);
  expect((await app.request("/api/me", { method: "HEAD" })).status).toBe(200);
  expect(await (await app.request("/api/me", { method: "PATCH" })).json()).toEqual({ error: "not_found" });
});

test("a member can adopt a valid browser time zone and still choose UTC in Settings", async () => {
  let timezone: string | null = null;
  const update = vi.fn(() => ({ set: (next: { timezone: string }) => ({ where: async () => { timezone = next.timezone; } }) }));
  const select = () => ({ from: () => ({ where: async () => [{ timezone }] }) });
  const accountDb = { update, select } as unknown as Db;
  const actor = { id: "11111111-1111-4111-8111-111111111111", email: "member@example.test", name: null, role: "member" } as const;
  const origin = "http://localhost";
  const app = new Hono();
  app.use("/api/*", async (c, next) => {
    c.set("actor", actor);
    c.set("actorId", actor.id);
    c.set("hostMember", true);
    await next();
  });
  app.use("/api/*", trustedOriginOnly({ mode: "single_user", trustedOrigins: [origin] }));
  app.use("/api/*", guardHostResources(accountDb));
  app.onError((error, c) => {
    const mapped = mapHttpError(error);
    if (!mapped) throw error;
    return mapped.kind === "response" ? mapped.response : c.json(mapped.body, mapped.status);
  });
  app.route("/api", actorRoutes(accountDb));
  const send = (method: string, path: string, timezone: string, requestOrigin = origin) => app.request(path, {
    method, headers: { origin: requestOrigin, "content-type": "application/json" }, body: JSON.stringify({ timezone }),
  });
  const path = "/api/me/timezone";
  expect(await (await app.request(path)).json()).toEqual({ timezone: "UTC" });
  expect(await (await app.request("/api/me")).json()).toMatchObject({ timezone: null });
  expect((await send("POST", `${path}/adopt`, "Asia/Ho_Chi_Minh", "http://other.test")).status).toBe(403);
  expect((await send("POST", `${path}/adopt`, "+07:00")).status).toBe(400);
  expect(update).not.toHaveBeenCalled();
  const adopted = await send("POST", `${path}/adopt`, "Asia/Ho_Chi_Minh");
  expect(adopted.status).toBe(200);
  expect(await adopted.json()).toEqual({ timezone: "Asia/Ho_Chi_Minh" });
  expect(await (await app.request(path)).json()).toEqual({ timezone: "Asia/Ho_Chi_Minh" });
  expect(await (await send("PUT", path, "UTC")).json()).toEqual({ timezone: "UTC" });
  expect(await (await app.request("/api/me")).json()).toMatchObject({ timezone: "UTC" });
});

// Routes mounted before the guard and the app-level middleware.
const BEFORE_GUARD = [
  "ALL /*",
  "ALL /api/*",
  "ALL /api/me/devices/web-session",
  "GET /api/auth-config",
  "GET /api/desktop-session",
  "GET /api/desktop-session/expired",
  "GET /api/auth/*",
  "GET /health",
  "POST /api/auth/*",
  "POST /api/bots/:botId/github",
  "POST /api/bots/:botId/webhook",
  "POST /api/device-sign-in/begin",
  "POST /api/device-sign-in/cancel",
  "POST /api/device-sign-in/exchange",
  "POST /api/invitations/accept",
  "POST /api/messaging/:provider/:integrationId",
  // Signed by the worker with a key derived from OWNBOT_SECRETS_KEY; not under /api, so Caddy never proxies it.
  "POST /internal/computers/request",
];

// Each protected route must have an explicit member access decision.
const HOST_ONLY = [
  "ALL /api/admin/*",
  "ALL /api/bots/:botId/sandbox/teaching/*",
  "ALL /api/bots/:botId/sandbox/website-logins/*",
  "ALL /api/provider-settings/*",
  "DELETE /api/admin/approvals/rules/:ruleId",
  "DELETE /api/admin/boundaries/rules/:ruleId",
  "DELETE /api/admin/invitations/:id",
  "DELETE /api/admin/member-providers/:provider",
  "DELETE /api/admin/people/:personId/access/bots/:resourceId",
  "DELETE /api/admin/people/:personId/access/mcp-servers/:resourceId",
  "DELETE /api/admin/people/:personId/sessions/:kind/:id",
  "DELETE /api/admin/voice",
  "DELETE /api/bots/:botId/connection-grants/:connectionId",
  "DELETE /api/bots/:botId/integrations/:provider",
  "DELETE /api/bots/:botId/mcp-servers/:serverId",
  "DELETE /api/bots/:botId/memories",
  "DELETE /api/bots/:botId/memories/:memoryId",
  "DELETE /api/bots/:botId/messaging/bindings/:bindingId/memories/:memoryId",
  "DELETE /api/bots/:botId/messaging/bindings/:id",
  "DELETE /api/bots/:botId/messaging/integrations/:provider",
  "DELETE /api/bots/:botId/policy-rules/:ruleId",
  "DELETE /api/bots/:botId/sandbox/teaching/:id",
  "DELETE /api/bots/:botId/sandbox/website-logins/:loginId",
  "DELETE /api/channels/:id/members/:botId",
  "DELETE /api/channels/:id/memories/:memoryId",
  "DELETE /api/connections/:connectionId",
  "DELETE /api/mcp-servers/:serverId",
  "DELETE /api/routines/waits/:id",
  "DELETE /api/schedules/waits/:id",
  "DELETE /api/secrets/:secretId",
  "DELETE /api/skills/:skillId",
  "GET /api/admin/approvals",
  "GET /api/admin/audit",
  "GET /api/admin/audit/export",
  "GET /api/admin/boundaries",
  "GET /api/admin/host/skill-learning",
  "GET /api/admin/invitations",
  "GET /api/admin/member-providers",
  "GET /api/admin/people",
  "GET /api/admin/people/:personId/access",
  "GET /api/admin/people/:personId/sessions",
  "GET /api/admin/sign-in-activity",
  "GET /api/admin/voice",
  "GET /api/bot-templates",
  "GET /api/bots/:botId/connection-grants",
  "GET /api/bots/:botId/integrations",
  "GET /api/bots/:botId/memories",
  "GET /api/bots/:botId/messaging/bindings",
  "GET /api/bots/:botId/messaging/bindings/:bindingId/memories",
  "GET /api/bots/:botId/messaging/deliveries",
  "GET /api/bots/:botId/messaging/integrations",
  "GET /api/bots/:botId/notifications",
  "GET /api/bots/:botId/policy-rules",
  "GET /api/bots/:botId/sandbox/activity",
  "GET /api/bots/:botId/sandbox/egress",
  "GET /api/bots/:botId/sandbox/files",
  "GET /api/bots/:botId/sandbox/files/download",
  "GET /api/bots/:botId/sandbox/screen/status",
  "GET /api/bots/:botId/sandbox/teaching",
  "GET /api/bots/:botId/sandbox/website-logins",
  "GET /api/bots/:botId/sandbox/website-logins/:loginId",
  "GET /api/bots/:botId/sandbox/workspace-revisions",
  "GET /api/bots/:botId/skills",
  "GET /api/bots/:id/template",
  "GET /api/channels",
  "GET /api/channels/:id",
  "GET /api/channels/:id/memories",
  "GET /api/channels/:id/messages",
  "GET /api/channels/:id/messages/:messageId",
  "GET /api/channels/:id/read-state",
  "GET /api/channels/:id/tasks",
  "GET /api/channels/:id/tasks/:taskId",
  "GET /api/channels/:id/waiting",
  "GET /api/channels/execution-threads/:threadId",
  "GET /api/channels/unread-count",
  "GET /api/connections",
  "GET /api/connections/:connectionId/tools",
  "GET /api/connections/:connectorId/callback",
  "GET /api/connections/:connectorId/connect/:state",
  "GET /api/connections/catalog",
  "GET /api/provider-settings",
  "GET /api/provider-settings/:id/models",
  "GET /api/routines/waits",
  "GET /api/sandbox/takeovers",
  "GET /api/schedules/waits",
  "GET /api/secrets",
  "GET /api/skills",
  "GET /api/skills/:skillId",
  "GET /api/skills/:skillId/revisions/:revisionId",
  "GET /api/worker-status",
  "PATCH /api/admin/approvals/rules/:ruleId",
  "PATCH /api/admin/approvals/settings",
  "PATCH /api/bots/:botId/memories/:memoryId",
  "PATCH /api/bots/:botId/sandbox/egress",
  "PATCH /api/bots/:botId/skills/:skillId/revision",
  "PATCH /api/channels/:id",
  "PATCH /api/mcp-servers/:serverId",
  "PATCH /api/provider-settings/preferences",
  "POST /api/admin/approvals/rules",
  "POST /api/admin/boundaries/dry-run",
  "POST /api/admin/boundaries/rules",
  "POST /api/admin/invitations",
  "POST /api/admin/people/:personId/restore",
  "POST /api/admin/people/:personId/revoke",
  "POST /api/admin/voice/test",
  "POST /api/bot-templates/install",
  "POST /api/bot-templates/preview",
  "POST /api/bots/:botId/integrations/:provider/rotate",
  "POST /api/bots/:botId/integrations/:provider/setup",
  "POST /api/bots/:botId/memories",
  "POST /api/bots/:botId/messaging/bindings",
  "POST /api/bots/:botId/messaging/integrations/:provider/rotate",
  "POST /api/bots/:botId/messaging/integrations/:provider/setup",
  "POST /api/bots/:botId/policy-rules",
  "POST /api/bots/:botId/sandbox/files/upload",
  "POST /api/bots/:botId/sandbox/maintenance",
  "POST /api/bots/:botId/sandbox/screen/control",
  "POST /api/bots/:botId/sandbox/screen/done",
  "POST /api/bots/:botId/sandbox/screen/heartbeat",
  "POST /api/bots/:botId/sandbox/screen/prewarm",
  "POST /api/bots/:botId/sandbox/screen/release",
  "POST /api/bots/:botId/sandbox/screen/renew",
  "POST /api/bots/:botId/sandbox/screen/screenshot",
  "POST /api/bots/:botId/sandbox/screen/skip",
  "POST /api/bots/:botId/sandbox/screen/start",
  "POST /api/bots/:botId/sandbox/screen/stop",
  "POST /api/bots/:botId/sandbox/screen/view",
  "POST /api/bots/:botId/sandbox/screen/wake",
  "POST /api/bots/:botId/sandbox/teaching",
  "POST /api/bots/:botId/sandbox/teaching/:id/protected-input",
  "POST /api/bots/:botId/sandbox/teaching/:id/save",
  "POST /api/bots/:botId/sandbox/teaching/:id/stop",
  "POST /api/bots/:botId/sandbox/teaching/:id/test",
  "POST /api/bots/:botId/sandbox/terminal",
  "POST /api/bots/:botId/sandbox/website-logins",
  "POST /api/bots/:id/lift-restriction",
  "POST /api/channels",
  "POST /api/channels/:id/memories",
  "POST /api/channels/:id/messages",
  "POST /api/channels/:id/read-state",
  "POST /api/channels/:id/reset",
  "POST /api/channels/:id/send",
  "POST /api/channels/:id/tasks",
  "POST /api/channels/:id/tasks/:taskId/cancel",
  "POST /api/channels/:id/tasks/:taskId/resume",
  "POST /api/channels/:id/tasks/:taskId/stop",
  "POST /api/connections/connect",
  "POST /api/connections/connect/check",
  "POST /api/mcp-servers",
  "POST /api/mcp-servers/:serverId/test",
  "POST /api/provider-settings/:id",
  "POST /api/remote-agents/test",
  "POST /api/secrets",
  "POST /api/skills",
  "POST /api/skills/:skillId/copy",
  "POST /api/skills/:skillId/revisions",
  "POST /api/skills/import/github",
  "POST /api/skills/import/preview",
  "POST /api/skills/import/save",
  "POST /api/vault/mcp-secrets/:id/remove",
  "PUT /api/admin/boundaries/mode",
  "PUT /api/admin/host/skill-learning",
  "PUT /api/admin/member-providers/:provider",
  "PUT /api/admin/people/:personId/access/bots/:resourceId",
  "PUT /api/admin/people/:personId/access/mcp-servers/:resourceId",
  "PUT /api/admin/people/:personId/role",
  "PUT /api/admin/voice",
  "PUT /api/bots/:botId/connection-grants/:connectionId",
  "PUT /api/bots/:botId/mcp-servers/:serverId",
  "PUT /api/bots/:botId/sandbox/egress",
  "PUT /api/bots/:botId/sandbox/website-logins/:loginId",
  "PUT /api/bots/:botId/skills/:skillId",
  "PUT /api/channels/:id/members/:botId",
  "PUT /api/secrets/:secretId",
];

test("every registered route has an explicit member access decision", () => {
  const auth = { mode: "providers", trustedOrigins: [], settings: { baseUrl: "http://localhost", initialAdminEmails: [] } } as unknown as AppAuth;
  const app = createApp({
    db, auth, durable: false,
    composio: { apiKey: "test", baseUrl: "https://example.test", toolkits: new Set(["github"]), connectMode: "reconcile" },
  });
  const decisions = [...BEFORE_GUARD, ...MEMBER_ROUTES, ...HOST_ONLY].sort();
  const routes = new Set(app.routes.map(({ method, path }) => `${method} ${path}`));
  expect([...routes].sort()).toEqual(decisions);
});
