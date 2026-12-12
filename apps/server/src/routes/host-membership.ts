import { Hono, type Context } from "hono";
import {
  HostAccessBodySchema, HostAccessResponseSchema, HostDeviceBodySchema, HostDeviceCreatedSchema,
  HostInviteBodySchema, HostInviteCreatedSchema, HostInvitesResponseSchema, HostSessionSchema, HostSessionsResponseSchema,
  HostBotAccessBodySchema, HostMemberProvidersSchema, ProviderIdSchema,
  MobilePushBodySchema, MobilePushRegistrationSchema, MobilePushStatusSchema,
} from "@ownbot/contracts";
import { AuthRequestError } from "../auth/errors.ts";
import { limitRequestBody } from "../http/request-body-limit.ts";
import { HostMembershipError, type HostMembershipService } from "../services/host-membership.ts";
import { requireAdmin } from "./admin-guard.ts";
import { parseBody, parseBotId } from "./bots.ts";

function id(raw: string): string {
  const parsed = parseBotId(raw);
  if (!parsed) throw new HostMembershipError("not_found");
  return parsed;
}

function sessionKind(raw: string) {
  const parsed = HostSessionSchema.shape.kind.safeParse(raw);
  if (!parsed.success) throw new HostMembershipError("not_found");
  return parsed.data;
}

/** Host management routes. Session keys and invitation codes are returned only when created. */
export function hostMembershipRoutes(service: HostMembershipService): Hono {
  const app = new Hono();
  app.get("/invitations", async (c) => {
    requireAdmin(c);
    return c.json(HostInvitesResponseSchema.parse(await service.invitations()));
  });
  app.post("/invitations", async (c) => {
    requireAdmin(c);
    const body = await parseBody(c, HostInviteBodySchema);
    c.header("Cache-Control", "no-store");
    return c.json(HostInviteCreatedSchema.parse(await service.invite(c.get("actor"), body)), 201);
  });
  app.delete("/invitations/:id", async (c) => {
    requireAdmin(c);
    await service.revokeInvitation(c.get("actor"), id(c.req.param("id")));
    return c.body(null, 204);
  });
  app.get("/people/:personId/access", async (c) => {
    requireAdmin(c);
    return c.json(HostAccessResponseSchema.parse(await service.access(c.get("actor"), id(c.req.param("personId")))));
  });
  app.on(["PUT", "DELETE"], "/people/:personId/access/bots/:resourceId", async (c) => {
    requireAdmin(c);
    const body = c.req.method === "PUT" ? await parseBody(c, HostBotAccessBodySchema) : undefined;
    await service.changeAccess(c.get("actor"), {
      personId: id(c.req.param("personId")), resourceId: id(c.req.param("resourceId")), kind: "bot",
      level: body?.level ?? "none", termsAccepted: body?.acknowledgeProviderTerms === true,
    });
    return c.body(null, 204);
  });
  app.on(["PUT", "DELETE"], "/people/:personId/access/mcp-servers/:resourceId", async (c) => {
    requireAdmin(c);
    const allow = c.req.method === "PUT";
    if (allow) await parseBody(c, HostAccessBodySchema);
    await service.changeAccess(c.get("actor"), {
      personId: id(c.req.param("personId")), resourceId: id(c.req.param("resourceId")), kind: "mcp", allow,
    });
    return c.body(null, 204);
  });
  app.get("/member-providers", async (c) => {
    requireAdmin(c);
    return c.json(HostMemberProvidersSchema.parse(await service.memberProviders()));
  });
  app.on(["PUT", "DELETE"], "/member-providers/:provider", async (c) => {
    requireAdmin(c);
    const provider = ProviderIdSchema.safeParse(c.req.param("provider"));
    if (!provider.success) throw new HostMembershipError("not_found");
    const allow = c.req.method === "PUT";
    const body = allow ? await parseBody(c, HostAccessBodySchema) : undefined;
    await service.changeMemberProvider(c.get("actor"), { provider: provider.data, allow, termsAccepted: body?.acknowledgeProviderTerms === true });
    return c.body(null, 204);
  });
  app.get("/people/:personId/sessions", async (c) => {
    requireAdmin(c);
    return c.json(HostSessionsResponseSchema.parse(await service.sessions(c.get("actor"), id(c.req.param("personId")))));
  });
  app.delete("/people/:personId/sessions/:kind/:id", async (c) => {
    requireAdmin(c);
    await service.revokeSession(c.get("actor"), id(c.req.param("personId")), id(c.req.param("id")), sessionKind(c.req.param("kind")));
    return c.body(null, 204);
  });
  return app;
}

export function deviceRoutes(service: HostMembershipService): Hono {
  const app = new Hono();
  app.get("/", async (c) => {
    const actor = c.get("actor");
    const { sessions } = await service.sessions(actor, actor.id);
    return c.json(HostSessionsResponseSchema.parse({ sessions: sessions.filter(({ kind }) => kind === "device") }));
  });
  app.post("/", async (c) => {
    const sessionId = c.get("browserSessionId");
    if (!sessionId) throw new AuthRequestError("forbidden");
    const { name } = await parseBody(c, HostDeviceBodySchema);
    c.header("Cache-Control", "no-store");
    return c.json(HostDeviceCreatedSchema.parse(await service.createDeviceKey(c.get("actor"), sessionId, name)), 201);
  });
  app.delete("/current", async (c) => {
    const actor = c.get("actor");
    await service.revokeSession(actor, actor.id, currentDevice(c), "device");
    return c.body(null, 204);
  });
  app.get("/current/push-token", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(MobilePushStatusSchema.parse(await service.pushStatus(c.get("actorId"), currentDevice(c))));
  });
  app.put("/current/push-token", async (c) => {
    const deviceId = currentDevice(c);
    c.req.raw = await limitRequestBody(c.req.raw, 1024);
    const { token } = await parseBody(c, MobilePushBodySchema);
    c.header("Cache-Control", "no-store");
    return c.json(MobilePushRegistrationSchema.parse(await service.registerPush(c.get("actorId"), deviceId, token)));
  });
  app.delete("/current/push-token", async (c) => {
    await service.unregisterPush(c.get("actorId"), currentDevice(c));
    return c.body(null, 204);
  });
  app.delete("/:id", async (c) => {
    const actor = c.get("actor");
    await service.revokeSession(actor, actor.id, id(c.req.param("id")), "device");
    return c.body(null, 204);
  });
  return app;
}

function currentDevice(c: Context): string {
  const deviceId = c.get("deviceId");
  if (c.get("credential") !== "device" || !deviceId) throw new HostMembershipError("not_found");
  return deviceId;
}
