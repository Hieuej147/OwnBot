import { Hono, type Context } from "hono";
import { z } from "zod";
import { BotIdSchema, CreateBotBodySchema, LiftBotRestrictionBodySchema, UpdateBotBodySchema } from "@ownbot/contracts";
import { BotError, type BotService } from "../services/bots.ts";
import type { BotTemplateService } from "../services/bot-templates.ts";
import { RequestError } from "../http/errors.ts";
import { requireAdmin } from "./admin-guard.ts";

/** Bot ids come from the URL; anything that is not a uuid cannot name a bot. */
export function parseBotId(raw: string): string | undefined {
  const parsed = BotIdSchema.safeParse(raw);
  return parsed.success ? parsed.data.toLowerCase() : undefined;
}

/** The JSON body read by `schema`; a RequestError invalid_json or invalid_body (with its issues) otherwise. */
export async function parseBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new RequestError("invalid_json");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    }));
    throw new RequestError("invalid_body", { issues });
  }
  return parsed.data;
}

function botId(raw: string): string {
  const id = parseBotId(raw);
  if (!id) throw new BotError("not_found");
  return id;
}

export function botRoutes(service: BotService, templates: BotTemplateService): Hono {
  const app = new Hono();
  app.get("/", async (c) => c.json(await service.list(c.get("actorId"), c.get("hostMember"))));
  app.post("/", async (c) => {
    const body = await parseBody(c, CreateBotBodySchema);
    return c.json(await service.create(c.get("actorId"), body, c.get("hostMember")), 201);
  });
  app.get("/:id", async (c) => c.json({ bot: await service.get(c.get("actorId"), botId(c.req.param("id")), c.get("hostMember")) }));
  app.get("/:id/template", async (c) => {
    const template = await templates.export(c.get("actorId"), botId(c.req.param("id")));
    c.header("Cache-Control", "no-store");
    c.header("Content-Disposition", 'attachment; filename="ownbot-template.json"');
    return c.json(template);
  });
  app.patch("/:id", async (c) => {
    const userId = c.get("actorId");
    const current = await service.mutable(userId, botId(c.req.param("id")));
    const body = await parseBody(c, UpdateBotBodySchema);
    return c.json(await service.update(current, body, userId, c.get("hostMember") ? userId : undefined));
  });
  app.post("/:id/lift-restriction", async (c) => {
    const id = botId(c.req.param("id"));
    const actorId = requireAdmin(c);
    const body = await parseBody(c, LiftBotRestrictionBodySchema);
    return c.json(await service.liftRestriction(actorId, id, body.updatedAt));
  });
  app.delete("/:id", async (c) => {
    const id = botId(c.req.param("id"));
    if (c.get("hostMember")) {
      await service.get(c.get("actorId"), id, true);
      requireAdmin(c);
    }
    await service.archive(c.get("actorId"), id);
    return c.body(null, 204);
  });
  return app;
}
