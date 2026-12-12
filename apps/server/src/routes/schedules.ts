import { Hono } from "hono";
import { z } from "zod";
import { BotWaitListSchema, CreateScheduleBodySchema, RoutineRunsQuerySchema, RoutineRunListSchema, RoutineRunNowResponseSchema, UpdateScheduleBodySchema, ScheduleFireQuerySchema } from "@ownbot/contracts";
import { ScheduleError, type ScheduleService } from "@ownbot/runner/services/schedules.ts";
import { parseBody } from "./bots.ts";

const idSchema = z.string().uuid();
function id(raw: string): string { const result = idSchema.safeParse(raw); if (!result.success) throw new ScheduleError("not_found"); return result.data.toLowerCase(); }

export function scheduleRoutes(service: ScheduleService): Hono {
  const app = new Hono();
  app.get("/", async (c) => c.json({ schedules: await service.listVisible(c.get("actorId")) }));
  app.get("/waits", async (c) => c.json(BotWaitListSchema.parse({ waits: await service.waits(c.get("actorId")) })));
  app.delete("/waits/:id", async (c) => { await service.cancelWait(c.get("actorId"), id(c.req.param("id"))); return c.body(null, 204); });
  app.get("/:id/runs", async (c) => {
    const scheduleId = id(c.req.param("id"));
    const query = RoutineRunsQuerySchema.safeParse(c.req.query());
    if (!query.success) {
      await service.requireOwned(c.get("actorId"), scheduleId);
      throw new ScheduleError("invalid_schedule");
    }
    return c.json(RoutineRunListSchema.parse(await service.runs(c.get("actorId"), scheduleId, query.data)));
  });
  app.get("/:id/fires", async (c) => {
    const scheduleId = id(c.req.param("id"));
    const query = ScheduleFireQuerySchema.safeParse(c.req.query());
    if (!query.success) {
      await service.requireOwned(c.get("actorId"), scheduleId);
      throw new ScheduleError("invalid_schedule");
    }
    return c.json(await service.fires(c.get("actorId"), scheduleId, query.data));
  });
  app.post("/", async (c) => {
    const body = await parseBody(c, CreateScheduleBodySchema);
    if (body.triggers?.some((trigger) => trigger.type !== "cron")) throw new ScheduleError("invalid_schedule");
    return c.json({ schedule: await service.create(c.get("actorId"), body) }, 201);
  });
  app.patch("/:id", async (c) => {
    const scheduleId = id(c.req.param("id"));
    await service.requireOwned(c.get("actorId"), scheduleId);
    const body = await parseBody(c, UpdateScheduleBodySchema);
    if (body.triggers?.some((trigger) => trigger.type !== "cron")) throw new ScheduleError("invalid_schedule");
    return c.json({ schedule: await service.update(c.get("actorId"), scheduleId, body) });
  });
  app.post("/:id/enable", async (c) => c.json({ schedule: await service.enable(c.get("actorId"), id(c.req.param("id"))) }));
  app.post("/:id/disable", async (c) => c.json({ schedule: await service.pause(c.get("actorId"), id(c.req.param("id"))) }));
  app.post("/:id/run", async (c) => c.json(RoutineRunNowResponseSchema.parse(await service.runNow(c.get("actorId"), id(c.req.param("id")))), 202));
  app.delete("/:id", async (c) => { await service.remove(c.get("actorId"), id(c.req.param("id"))); return c.body(null, 204); });
  return app;
}
