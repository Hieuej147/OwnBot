import { Hono } from "hono";
import { requireAdmin, requireAdminActor } from "./admin-guard.ts";
import { MemberWebAccessSettingSchema, ModelGatewayProviderSchema, SharedProviderQuotaSchema, OwnerGatewayProviderSchema, OwnerProviderGrantBodySchema, OwnerSubscriptionProviderSchema, PersonRoleBodySchema } from "@ownbot/contracts";
import { AuthRequestError } from "../auth/errors.ts";
import { RequestError } from "../http/errors.ts";
import { PeopleError, type PeopleService } from "../services/people.ts";
import { parseBody, parseBotId } from "./bots.ts";

function personId(raw: string | undefined): string {
  const id = parseBotId(raw ?? "");
  if (!id) throw new PeopleError("not_found");
  return id;
}

const ACTIVITY_DEFAULT = 50;

export function memberExitRoutes(service: PeopleService): Hono {
  const app = new Hono();
  app.post("/leave", async (c) => {
    await service.leave(c.get("actor"));
    return c.body(null, 204);
  });
  return app;
}

/** /api/admin: user administration and sign-in activity. */
export function peopleRoutes(service: PeopleService): Hono {
  const app = new Hono();
  app.get("/people", async (c) => {
    const actor = requireAdminActor(c);
    c.header("Cache-Control", "private, no-store");
    return c.json(await service.list(actor, c.req.query("teamQuotas") === "1"));
  });
  app.get("/host/member-web-access", async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json({ allowed: await service.allMembersWebAccess(requireAdminActor(c)) });
  });
  app.put("/host/member-web-access", async (c) => {
    const actor = requireAdminActor(c);
    if (actor.role !== "owner") throw new AuthRequestError("forbidden");
    const { allowed } = await parseBody(c, MemberWebAccessSettingSchema);
    await service.setMemberWebAccess(actor.id, allowed);
    return c.body(null, 204);
  });
  app.get("/people/:personId/web-access", async (c) => {
    const actor = requireAdminActor(c);
    if (actor.role !== "owner") throw new AuthRequestError("forbidden");
    c.header("Cache-Control", "private, no-store");
    return c.json({ allowed: await service.memberWebAccess(actor, personId(c.req.param("personId"))) });
  });
  app.put("/people/:personId/web-access", async (c) => {
    const actor = requireAdminActor(c);
    if (actor.role !== "owner") throw new AuthRequestError("forbidden");
    const member = personId(c.req.param("personId"));
    const { allowed } = await parseBody(c, MemberWebAccessSettingSchema);
    await service.setMemberWebAccess(actor.id, allowed, member);
    return c.body(null, 204);
  });
  app.get("/people/:personId/web-visits", async (c) => {
    const actor = requireAdminActor(c);
    if (actor.role !== "owner") throw new AuthRequestError("forbidden");
    c.header("Cache-Control", "private, no-store");
    return c.json({ visits: await service.memberWebVisits(actor, personId(c.req.param("personId"))) });
  });
  app.on(["PUT", "DELETE"], "/people/:personId/owner-providers/:provider", async (c) => {
    const actor = requireAdminActor(c);
    if (actor.role !== "owner") throw new AuthRequestError("forbidden");
    const member = personId(c.req.param("personId"));
    const provider = OwnerGatewayProviderSchema.safeParse(c.req.param("provider"));
    if (!provider.success) throw new PeopleError("not_found");
    const grant = c.req.method === "PUT" ? await parseBody(c, OwnerProviderGrantBodySchema) : undefined;
    if (grant?.mode === "owner_subscription" && !OwnerSubscriptionProviderSchema.safeParse(provider.data).success) throw new RequestError("invalid_body");
    await service.ownerProvider(actor, member, provider.data, grant);
    return c.body(null, 204);
  });
  app.put("/people/:personId/team-providers/:provider/quota", async (c) => {
    const actor = requireAdminActor(c);
    if (actor.role !== "owner") throw new AuthRequestError("forbidden");
    const member = personId(c.req.param("personId"));
    const provider = ModelGatewayProviderSchema.safeParse(c.req.param("provider"));
    if (!provider.success) throw new PeopleError("not_found");
    await service.sharedProviderQuota(actor, member, provider.data, await parseBody(c, SharedProviderQuotaSchema));
    return c.body(null, 204);
  });
  app.put("/people/:personId/role", async (c) => {
    const actor = requireAdminActor(c);
    const id = personId(c.req.param("personId"));
    const { role } = await parseBody(c, PersonRoleBodySchema);
    await service.setRole(actor, id, role);
    return c.body(null, 204);
  });
  app.post("/people/:personId/revoke", async (c) => {
    await service.revoke(requireAdminActor(c), personId(c.req.param("personId")));
    return c.body(null, 204);
  });
  app.post("/people/:personId/restore", async (c) => {
    await service.restore(requireAdminActor(c), personId(c.req.param("personId")));
    return c.body(null, 204);
  });
  app.get("/sign-in-activity", async (c) => {
    requireAdmin(c);
    const raw = c.req.query("limit");
    const limit = raw === undefined ? ACTIVITY_DEFAULT : Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new RequestError("invalid_query");
    return c.json(await service.activity(limit));
  });
  return app;
}
