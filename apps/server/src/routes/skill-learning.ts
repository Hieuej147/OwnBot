import { AnswerSkillQuestionSchema, SkillLearningSettingsSchema, ThreadIdSchema } from "@ownbot/contracts";
import { Hono } from "hono";
import { RequestError } from "../http/errors.ts";
import type { createSkillLearningService } from "../services/skill-learning.ts";
import { requireAdmin } from "./admin-guard.ts";
import { parseBody } from "./bots.ts";

type Service = ReturnType<typeof createSkillLearningService>;

function id(input: string): string {
  const parsed = ThreadIdSchema.safeParse(input);
  if (!parsed.success) throw new RequestError("not_found");
  return parsed.data.toLowerCase();
}

export function skillLearningSettingsRoutes(service: Service) {
  const app = new Hono();
  app.get("/", async (c) => {
    requireAdmin(c);
    return c.json({ mode: await service.mode() });
  });
  app.put("/", async (c) => {
    requireAdmin(c);
    const { mode } = await parseBody(c, SkillLearningSettingsSchema);
    return c.json({ mode: await service.setMode(mode) });
  });
  return app;
}

export function skillQuestionRoutes(service: Service) {
  const app = new Hono();
  app.post("/:id/skill-questions/:questionId", async (c) => {
    const scope = { userId: c.get("actorId"), threadId: id(c.req.param("id")), id: id(c.req.param("questionId")) };
    const { decision } = await parseBody(c, AnswerSkillQuestionSchema);
    return c.json(await service.answer(scope, decision));
  });
  return app;
}
