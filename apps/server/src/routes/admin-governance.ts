import { Hono } from "hono";
import {
  AdminAuditExportQuerySchema,
  AdminAuditQuerySchema,
  BoundaryDryRunBodySchema,
  CreateApprovalRuleBodySchema,
  CreateBoundaryRuleBodySchema,
  UpdateApprovalRuleBodySchema,
  UpdateBoundaryModeBodySchema,
  UpdateTeamApprovalSettingsBodySchema,
} from "@ownbot/contracts";
import { RequestError } from "../http/errors.ts";
import { ApprovalError, type ApprovalService } from "../services/approvals.ts";
import type { AuditService } from "../services/audit.ts";
import { BoundaryError, type BoundaryService } from "../services/boundaries.ts";
import { requireAdmin } from "./admin-guard.ts";
import { parseBody } from "./bots.ts";
import { csvResponse, ruleId } from "./route-helpers.ts";

/** /api/admin: Boundaries, team Approvals and everyone's Audit. Administrators only. */
export function adminGovernanceRoutes(deps: { boundaries: BoundaryService; approvals: ApprovalService; audit: AuditService }): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    requireAdmin(c);
    await next();
  });

  app.get("/boundaries", async (c) => c.json(await deps.boundaries.get()));
  app.put("/boundaries/mode", async (c) => {
    const { mode } = await parseBody(c, UpdateBoundaryModeBodySchema);
    return c.json(await deps.boundaries.setMode(requireAdmin(c), mode));
  });
  app.post("/boundaries/rules", async (c) => {
    const body = await parseBody(c, CreateBoundaryRuleBodySchema);
    return c.json({ rule: await deps.boundaries.add(requireAdmin(c), body) }, 201);
  });
  app.delete("/boundaries/rules/:ruleId", async (c) => {
    await deps.boundaries.remove(ruleId(c, () => new BoundaryError("not_found")));
    return c.body(null, 204);
  });
  app.post("/boundaries/dry-run", async (c) => {
    const { expression } = await parseBody(c, BoundaryDryRunBodySchema);
    return c.json(await deps.boundaries.dryRun(expression));
  });

  app.get("/approvals", async (c) => c.json(await deps.approvals.team()));
  app.patch("/approvals/settings", async (c) => {
    const body = await parseBody(c, UpdateTeamApprovalSettingsBodySchema);
    return c.json({ team: await deps.approvals.setTeam(requireAdmin(c), body) });
  });
  app.post("/approvals/rules", async (c) => {
    const body = await parseBody(c, CreateApprovalRuleBodySchema);
    return c.json({ rule: await deps.approvals.addTeamRule(requireAdmin(c), body) }, 201);
  });
  app.patch("/approvals/rules/:ruleId", async (c) => {
    const id = ruleId(c, () => new ApprovalError("not_found"));
    const body = await parseBody(c, UpdateApprovalRuleBodySchema);
    return c.json({ rule: await deps.approvals.updateTeamRule(id, body) });
  });
  app.delete("/approvals/rules/:ruleId", async (c) => {
    await deps.approvals.removeTeamRule(ruleId(c, () => new ApprovalError("not_found")));
    return c.body(null, 204);
  });

  app.get("/audit", async (c) => {
    const query = AdminAuditQuerySchema.safeParse(c.req.queries());
    if (!query.success) throw new RequestError("invalid_query");
    return c.json(await deps.audit.adminList(query.data));
  });
  app.get("/audit/export", async (c) => {
    const query = AdminAuditExportQuerySchema.safeParse(c.req.queries());
    if (!query.success) throw new RequestError("invalid_query");
    return csvResponse(c, "audit.csv", await deps.audit.adminExport(requireAdmin(c), query.data));
  });
  return app;
}
