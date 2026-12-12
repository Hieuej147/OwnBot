import { Hono } from "hono";
import { requireAdmin } from "./admin-guard.ts";
import { PersonRoleBodySchema } from "@ownbot/contracts";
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
    await service.leave(c.get("actorId"));
    return c.body(null, 204);
  });
  return app;
}

/** /api/admin: user administration and sign-in activity. */
export function peopleRoutes(service: PeopleService): Hono {
  const app = new Hono();
  app.get("/people", async (c) => {
    requireAdmin(c);
    return c.json(await service.list());
  });
  app.put("/people/:personId/role", async (c) => {
    const actor = requireAdmin(c);
    const id = personId(c.req.param("personId"));
    const { role } = await parseBody(c, PersonRoleBodySchema);
    await service.setRole(actor, id, role);
    return c.body(null, 204);
  });
  app.post("/people/:personId/revoke", async (c) => {
    await service.revoke(requireAdmin(c), personId(c.req.param("personId")));
    return c.body(null, 204);
  });
  app.post("/people/:personId/restore", async (c) => {
    await service.restore(requireAdmin(c), personId(c.req.param("personId")));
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
