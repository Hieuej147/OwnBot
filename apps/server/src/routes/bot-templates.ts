import { Hono, type Context } from "hono";
import { BOT_TEMPLATE_MAX_BYTES, BotTemplateListSchema, BotTemplatePreviewResponseSchema, InstallBotTemplateSchema } from "@ownbot/contracts";
import { readSkillBytes } from "../../../../packages/contracts/src/skills.node.ts";
import { BotTemplateError, templateProblem, type BotTemplateService } from "../services/bot-templates.ts";
import { RequestError } from "../http/errors.ts";

async function readJson(c: Context, max: number) {
  let bytes: Uint8Array;
  try {
    bytes = await readSkillBytes(c.req.raw.body, max);
  } catch {
    return { problem: templateProblem("too_large") };
  }
  try {
    return { data: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown };
  } catch {
    return { problem: templateProblem("invalid_json") };
  }
}

export function botTemplateRoutes(service: BotTemplateService): Hono {
  const app = new Hono();
  app.get("/", async (c) => c.json(BotTemplateListSchema.parse(await service.list())));
  app.post("/preview", async (c) => {
    const body = await readJson(c, BOT_TEMPLATE_MAX_BYTES);
    if (body.problem) return c.json({ preview: null, problems: [body.problem] });
    return c.json(BotTemplatePreviewResponseSchema.parse(await service.preview(body.data)));
  });
  app.post("/install", async (c) => {
    // Allow the install envelope in addition to the individual template's JSON budget.
    const body = await readJson(c, BOT_TEMPLATE_MAX_BYTES + 1024);
    if (body.problem) throw new BotTemplateError([body.problem], body.problem.kind === "too_large" ? 413 : 400);
    const input = InstallBotTemplateSchema.safeParse(body.data);
    if (!input.success) throw new RequestError("invalid_body");
    return c.json(await service.install(c.get("actorId"), input.data), 201);
  });
  return app;
}
