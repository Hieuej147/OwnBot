import {
  ACTION_INTENTS,
  BOUNDARY_DRY_RUN_ROWS,
  BoundariesResponseSchema,
  BoundaryDryRunResponseSchema,
  INITIATOR_KINDS,
  type ActionIntent,
  type AuditTarget,
  type BoundariesResponse,
  type BoundaryDryRunResponse,
  type BoundaryMode,
  type BoundaryRuleRow,
  type CreateBoundaryRuleBody,
  type InitiatorKind,
  type PolicyContext,
} from "@ownbot/contracts";
import { boundaryContext, boundaryExpressionProblem, boundaryHit } from "@ownbot/core";
import {
  type Db,
  type PolicyBoundaryRow,
  deleteBoundaryRule,
  getGovernanceSettings,
  insertBoundaryRule,
  listBoundaryRules,
  listDeploymentAuditEvents,
  updateGovernanceSettings,
} from "@ownbot/db";

export class BoundaryError extends Error {
  constructor(readonly code: "not_found" | "invalid_expression" | "boundary_limit", readonly reason?: string) {
    super(code);
    this.name = "BoundaryError";
  }
}

function row(rule: PolicyBoundaryRow): BoundaryRuleRow {
  return { id: rule.id, label: rule.label, expression: rule.expression, createdAt: rule.createdAt.toISOString() };
}

const DRY_RUN_EXAMPLES = 10;

/** A recorded action as a Boundaries rule would have seen it; what the trail never kept is empty. */
function recordedContext(event: { action: string; intent: string; initiatorKind: string; botId: string | null; userId: string; target: AuditTarget }): PolicyContext {
  const { host, server, composioToolkit, path } = event.target;
  return {
    tool: event.action,
    intent: (ACTION_INTENTS as readonly string[]).includes(event.intent) ? (event.intent as ActionIntent) : "write",
    initiator: (INITIATOR_KINDS as readonly string[]).includes(event.initiatorKind) ? (event.initiatorKind as InitiatorKind) : "person",
    botId: event.botId ?? "",
    userId: event.userId,
    ...(host !== undefined ? { host } : {}),
    ...(server !== undefined ? { server } : {}),
    ...(composioToolkit !== undefined ? { composioToolkit } : {}),
    ...(path !== undefined ? { path } : {}),
  };
}

/** Admin → Boundaries (OpenBot): the deployment's "Bots may never" rules and Trial mode. */
export function createBoundaryService(db: Db) {
  return {
    async get(): Promise<BoundariesResponse> {
      const [settings, rules] = [await getGovernanceSettings(db), await listBoundaryRules(db)];
      return BoundariesResponseSchema.parse({ mode: settings.boundaryMode, rules: rules.map(row) });
    },
    async setMode(adminId: string, mode: BoundaryMode): Promise<BoundariesResponse> {
      await updateGovernanceSettings(db, { boundaryMode: mode, updatedBy: adminId });
      return this.get();
    },
    /** Saves a rule only once its expression answers true or false; a broken rule would refuse everything. */
    async add(adminId: string, body: CreateBoundaryRuleBody): Promise<BoundaryRuleRow> {
      const problem = boundaryExpressionProblem(body.expression);
      if (problem) throw new BoundaryError("invalid_expression", problem);
      const result = await insertBoundaryRule(db, { label: body.label, expression: body.expression, createdBy: adminId });
      if (result.status === "limit") throw new BoundaryError("boundary_limit");
      return row(result.rule);
    },
    async remove(id: string): Promise<void> {
      if (!(await deleteBoundaryRule(db, id))) throw new BoundaryError("not_found");
    },
    /**
     * "Test first": the recent recorded actions (BOUNDARY_DRY_RUN_ROWS) the expression would have
     * refused. Reads only; nothing is saved and nothing is written to the trail. Commands are never
     * recorded, so a rule on `command` matches none of them.
     */
    async dryRun(expression: string): Promise<BoundaryDryRunResponse> {
      const broken = boundaryExpressionProblem(expression) !== null;
      const recorded = await listDeploymentAuditEvents(db, { decisionsOnly: true, limit: BOUNDARY_DRY_RUN_ROWS });
      const rule = [{ id: "dry-run", label: "dry run", expression }];
      const refused = recorded.filter((event) => boundaryHit(rule, boundaryContext(recordedContext(event))) !== null);
      return BoundaryDryRunResponseSchema.parse({
        checked: recorded.length,
        wouldRefuse: refused.length,
        broken,
        examples: refused.slice(0, DRY_RUN_EXAMPLES).map((event) => ({ id: event.id, action: event.action, botId: event.botId, createdAt: event.createdAt.toISOString() })),
      });
    },
  };
}
export type BoundaryService = ReturnType<typeof createBoundaryService>;
