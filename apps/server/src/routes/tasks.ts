import { z } from "zod";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { CreateTaskInputSchema, TaskActionInputSchema, TaskDetailSchema, TaskListQuerySchema, TaskListSchema, ThreadIdSchema } from "@ownbot/contracts";
import { RequestError } from "../http/errors.ts";
import { TaskError, type TaskService } from "../services/tasks.ts";
import { parseBody } from "./bots.ts";

function id(raw: string) {
  const parsed = ThreadIdSchema.safeParse(raw);
  if (!parsed.success) throw new TaskError("not_found");
  return parsed.data.toLowerCase();
}

export function taskRoutes(service: TaskService): Hono {
  const app = new Hono();
  const limit = bodyLimit({ maxSize: 256 * 1024, onError: () => { throw new RequestError("body_too_large"); } });
  app.get("/", async (c) => {
    const query = TaskListQuerySchema.safeParse(c.req.query());
    if (!query.success) throw new RequestError("invalid_query");
    return c.json(TaskListSchema.parse(await service.list(c.get("actorId"), query.data.scope)));
  });
  app.post("/", limit, async (c) => {
    const body = await parseBody(c, CreateTaskInputSchema.extend({ botId: z.string() }));
    return c.json(TaskDetailSchema.parse(await service.create(c.get("actorId"), { ...body, botId: id(body.botId) })), 201);
  });
  app.get("/:id", async (c) => {
    const detail = await service.detail(c.get("actorId"), id(c.req.param("id")));
    return c.json(TaskDetailSchema.parse(detail));
  });
  app.post("/:id/actions", async (c, next) => {
    await service.requireTask(c.get("actorId"), id(c.req.param("id")));
    await next();
  }, limit, async (c) => {
    await service.action(c.get("actorId"), id(c.req.param("id")), await parseBody(c, TaskActionInputSchema));
    return c.body(null, 204);
  });
  return app;
}
