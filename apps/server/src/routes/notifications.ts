import { Hono } from "hono";
import { z } from "zod";
import { NotificationQuerySchema, NotificationReadBodySchema } from "@ownbot/contracts";
import type { NotificationService } from "../services/notifications.ts";
import { RoutineHookError } from "../services/routine-hooks.ts";
import { RequestError } from "../http/errors.ts";
import { parseBody } from "./bots.ts";
const id = (raw: string) => { const parsed = z.string().uuid().safeParse(raw); if (!parsed.success) throw new RoutineHookError("not_found"); return parsed.data.toLowerCase(); };
export function botNotificationRoutes(service: NotificationService): Hono {
  const app = new Hono();
  app.get("/", async (c) => { const query = NotificationQuerySchema.safeParse(c.req.query()); if (!query.success) throw new RequestError("invalid_query"); return c.json(await service.list(c.get("actorId"), id(c.req.param("botId")!), query.data)); });
  return app;
}
export function notificationRoutes(service: NotificationService): Hono {
  const app = new Hono();
  app.get("/", async (c) => {
    const query = NotificationQuerySchema.safeParse(c.req.query());
    if (!query.success) throw new RequestError("invalid_query");
    return c.json(await service.list(c.get("actorId"), undefined, query.data));
  });
  app.patch("/:id", async (c) => { await service.mark(c.get("actorId"), id(c.req.param("id")), (await parseBody(c, NotificationReadBodySchema)).read); return c.body(null, 204); });
  app.post("/:id/complete", async (c) => { await service.complete(c.get("actorId"), id(c.req.param("id"))); return c.body(null, 204); });
  return app;
}
export function workerStatusRoutes(service: NotificationService): Hono {
  const app = new Hono(); app.get("/", async (c) => c.json(await service.status(c.get("actorId")))); return app;
}
