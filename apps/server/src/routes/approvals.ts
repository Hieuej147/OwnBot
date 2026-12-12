import { Hono } from "hono";
import {
  AnswerApprovalBodySchema,
  CreateApprovalRuleBodySchema,
  UpdateApprovalPreferencesBodySchema,
  UpdateApprovalRuleBodySchema,
} from "@ownbot/contracts";
import { ApprovalError, type ApprovalService } from "../services/approvals.ts";
import type { RunRequestService } from "../services/run-requests.ts";
import { ruleId } from "./route-helpers.ts";
import { parseBody, parseBotId } from "./bots.ts";

/** /api/approvals: the signed-in person's own Approvals, and what waits for them. */
export function approvalRoutes(deps: { approvals: ApprovalService; runRequests: RunRequestService }): Hono {
  const app = new Hono();
  app.get("/", async (c) => c.json(await deps.approvals.get(c.get("actorId"))));
  app.patch("/preferences", async (c) => {
    const body = await parseBody(c, UpdateApprovalPreferencesBodySchema);
    return c.json({ preferences: await deps.approvals.setPreferences(c.get("actorId"), body) });
  });
  app.post("/rules", async (c) => {
    const body = await parseBody(c, CreateApprovalRuleBodySchema);
    return c.json({ rule: await deps.approvals.addRule(c.get("actorId"), body) }, 201);
  });
  app.patch("/rules/:ruleId", async (c) => {
    const id = ruleId(c, () => new ApprovalError("not_found"));
    const body = await parseBody(c, UpdateApprovalRuleBodySchema);
    return c.json({ rule: await deps.approvals.updateRule(c.get("actorId"), id, body) });
  });
  app.delete("/rules/:ruleId", async (c) => {
    await deps.approvals.removeRule(c.get("actorId"), ruleId(c, () => new ApprovalError("not_found")));
    return c.body(null, 204);
  });
  app.get("/inbox", async (c) => c.json(await deps.approvals.inbox(c.get("actorId"))));
  /** Answers one waiting item; the item must be the person's and still pending (else 404 / 409). */
  app.post("/inbox/:interruptId/answer", async (c) => {
    const actorId = c.get("actorId");
    const interruptId = parseBotId(c.req.param("interruptId") ?? "");
    const item = interruptId ? (await deps.approvals.inbox(actorId)).items.find((entry) => entry.interruptId === interruptId) : undefined;
    if (!item) throw new ApprovalError("not_found");
    const answer = await parseBody(c, AnswerApprovalBodySchema);
    if (item.answerInChat) throw new ApprovalError("answer_in_chat");
    return c.json(await deps.runRequests.answer(actorId, { id: item.interruptId, botId: item.botId, threadId: item.threadId }, answer), 202);
  });
  return app;
}
