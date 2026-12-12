import { Hono } from "hono";
import { AllowToolBodySchema, PolicyRuleIdSchema } from "@ownbot/contracts";
import { PolicyRuleError, type PolicyRuleService } from "../services/policy-rules.ts";
import { parseBody, parseBotId } from "./bots.ts";

function botId(raw: string | undefined): string {
  const id = parseBotId(raw ?? "");
  if (!id) throw new PolicyRuleError("not_found");
  return id;
}

/** A bot’s allow rules remain visible and removable after archiving. */
export function policyRuleRoutes(service: PolicyRuleService): Hono {
  const app = new Hono();
  app.get("/", async (c) => c.json(await service.list(c.get("actorId"), botId(c.req.param("botId")))));
  app.post("/", async (c) => {
    const id = botId(c.req.param("botId"));
    const userId = c.get("actorId");
    await service.requireBot(userId, id);
    const body = await parseBody(c, AllowToolBodySchema);
    const result = await service.allow(userId, id, body, c.req.raw.signal);
    return c.json({ rule: result.rule }, result.created ? 201 : 200);
  });
  app.delete("/:ruleId", async (c) => {
    const id = botId(c.req.param("botId"));
    const userId = c.get("actorId");
    await service.requireBot(userId, id);
    const ruleId = PolicyRuleIdSchema.safeParse(c.req.param("ruleId"));
    if (!ruleId.success) throw new PolicyRuleError("not_found");
    await service.remove(userId, id, ruleId.data.toLowerCase());
    return c.body(null, 204);
  });
  return app;
}
