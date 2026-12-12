import {
  SkillProcedureSchema, StartTeachingSchema, TeachIdSchema, TEACH_MAX_REQUEST_BYTES,
  TeachingCapabilitiesSchema, TeachingSessionSchema, TeachingStatusSchema, TeachingTestBodySchema, TeachingTestSchema,
  TEACH_PROTECTED_INPUT_BYTES, TeachProtectedInputSchema,
} from "@ownbot/contracts";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { RequestError } from "../http/errors.ts";
import { TeachTaskError, type TeachTaskService } from "../services/teach-task.ts";
import { parseBody, parseBotId } from "./bots.ts";

function owner(c: Context) {
  const botId = parseBotId(c.req.param("botId") ?? "");
  if (!botId) throw new TeachTaskError("not_found");
  return { botId, userId: c.get("actorId") };
}

function id(c: Context) {
  const parsed = TeachIdSchema.safeParse(c.req.param("id"));
  if (!parsed.success) throw new TeachTaskError("not_found");
  return parsed.data.toLowerCase();
}

export function teachTaskRoutes(service: TeachTaskService) {
  const app = new Hono();
  const limit = bodyLimit({ maxSize: TEACH_MAX_REQUEST_BYTES });
  const requireSession: MiddlewareHandler = async (c, next) => {
    if (!await service.get(owner(c), id(c))) throw new TeachTaskError("not_found");
    await next();
  };
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await service.requireOwner(owner(c));
    return next();
  });
  app.get("/", async (c) => c.json(TeachingStatusSchema.parse(await service.get(owner(c)))));
  app.get("/capabilities", async (c) => c.json(TeachingCapabilitiesSchema.parse(await service.capabilities(owner(c)))));
  app.post("/", limit, async (c) => c.json(TeachingSessionSchema.parse(await service.start(owner(c), await parseBody(c, StartTeachingSchema))), 201));
  app.post("/:id/stop", async (c) => {
    return c.json(TeachingSessionSchema.parse(await service.stop(owner(c), id(c))));
  });
  app.post("/:id/save", requireSession, limit, async (c) => {
    return c.json(TeachingSessionSchema.parse(await service.save(owner(c), id(c), await parseBody(c, SkillProcedureSchema))));
  });
  app.post("/:id/test", requireSession, limit, async (c) => {
    return c.json(TeachingTestSchema.parse(await service.test(owner(c), id(c), (await parseBody(c, TeachingTestBodySchema)).draft)), 202);
  });
  app.post("/:id/protected-input", requireSession, bodyLimit({ maxSize: TEACH_PROTECTED_INPUT_BYTES }), async (c) => {
    const input = TeachProtectedInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) throw new RequestError("invalid_body");
    await service.protectedInput(owner(c), id(c), input.data.value);
    return c.body(null, 204);
  });
  app.delete("/:id", async (c) => {
    await service.discard(owner(c), id(c));
    return c.body(null, 204);
  });
  return app;
}
