import { AllowRulesResponseSchema, FETCH_URL_TOOL, MCP_TOOL_PREFIX, WEB_SEARCH_TOOL, isConnectorToolName, storedCallTarget, type AllowToolBody, type AllowRule } from "@ownbot/contracts";
import {
  type Db,
  type PolicyRuleRow,
  allowToolForBot,
  deleteBotAllowRule,
  getBotForUser,
  listBotAllowRules,
  listGlobalPolicyRules,
  pendingToolCallForRule,
} from "@ownbot/db";
import { canAlwaysAllowTool, type ConnectorTools, type ToolRegistry } from "./policy-tools.ts";
import { checkWebUrl, webHost } from "@ownbot/adapters";

export class PolicyRuleError extends Error {
  constructor(readonly code: "not_found" | "invalid_body" | "unknown_tool" | "bot_archived") {
    super(code);
    this.name = "PolicyRuleError";
  }
}

function ruleResponse(rule: PolicyRuleRow): AllowRule {
  return { id: rule.id, label: rule.label, match: rule.match, createdAt: rule.createdAt.toISOString() };
}

export type PolicyRuleService = ReturnType<typeof createPolicyRuleService>;

export function createPolicyRuleService(deps: { db: Db; registry?: ToolRegistry; connectorTools?: ConnectorTools }) {
  const { db } = deps;
  async function requireBot(userId: string, botId: string): Promise<void> {
    if (!(await getBotForUser(db, { botId, userId }))) throw new PolicyRuleError("not_found");
  }
  return {
    requireBot,
    async list(userId: string, botId: string) {
      await requireBot(userId, botId);
      const rules = await listBotAllowRules(db, { userId, botId });
      const globalRules = await listGlobalPolicyRules(db, { userId });
      return AllowRulesResponseSchema.parse({ rules: rules.map(ruleResponse), globalRules: globalRules.map((rule) => ({ ...ruleResponse(rule), botId: null, effect: rule.effect })) });
    },
    async allow(userId: string, botId: string, body: AllowToolBody, signal: AbortSignal) {
    const { tool } = body;
    let host: string | undefined;
    const web = tool === FETCH_URL_TOOL || tool === WEB_SEARCH_TOOL;
    if (web || body.interruptId !== undefined) {
      if (!body.interruptId || (!web && !tool.startsWith(MCP_TOOL_PREFIX))) throw new PolicyRuleError("invalid_body");
      const call = await pendingToolCallForRule(db, { userId, botId, interruptId: body.interruptId });
      const stored = call && storedCallTarget(call);
      if (!stored || stored.name !== tool) throw new PolicyRuleError("not_found");
      if (tool === FETCH_URL_TOOL) {
        let args: unknown;
        try { args = JSON.parse(stored.arguments); } catch { throw new PolicyRuleError("invalid_body"); }
        const checked = args && typeof args === "object" && "url" in args && typeof args.url === "string" ? checkWebUrl(args.url) : null;
        if (!checked) throw new PolicyRuleError("invalid_body");
        host = webHost(checked);
        if (host.includes("*")) throw new PolicyRuleError("invalid_body");
      }
    }
    const scope = { userId: userId, botId };
    const known = isConnectorToolName(tool)
      ? deps.connectorTools !== undefined && canAlwaysAllowTool(tool, await deps.connectorTools({ ...scope, signal }))
      : web || canAlwaysAllowTool(tool, deps.registry);
    if (!known) throw new PolicyRuleError("unknown_tool");

    const result = await allowToolForBot(db, {
      userId: userId,
      botId,
      tool,
      ...(host ? { host } : {}),
      label: `always allow: ${tool}${host ? ` @ ${host}` : ""}`,
    });
    switch (result.status) {
      case "created":
        return { rule: ruleResponse(result.rule), created: true };
      case "existing":
        return { rule: ruleResponse(result.rule), created: false };
      case "bot_archived":
        throw new PolicyRuleError("bot_archived");
      case "bot_not_found":
        // Removed by a concurrent request after the check above.
        throw new PolicyRuleError("not_found");
    }
    },
    async remove(userId: string, botId: string, ruleId: string): Promise<void> {
      if (!(await deleteBotAllowRule(db, { userId, botId, ruleId }))) throw new PolicyRuleError("not_found");
    },
  };
}
