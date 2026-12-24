import type {
  ActionCheck,
  ActionGateway,
  ActionPermit,
  ActionScope,
  AuditRecord,
  AuditStore,
  GovernOutcome,
  GovernedAction,
  PolicySource,
} from "@ownbot/adapter-kit";
import { ProviderToolQualifierSchema, RUN_AGENT_TOOL, USER_COMPUTER_COMMAND_TOOL, USER_COMPUTER_STOP_TOOL, USER_COMPUTER_SCREENSHOT_TOOL, USER_COMPUTER_WINDOWS_TOOL, isUserComputerScreenAction, type PolicyContext, type PolicyDecision, type PolicyDecisionSource, type RunLease, type ToolPolicyMode, TOOL_NAME_MAX_LENGTH } from "@ownbot/contracts";
import { type Reviewer, decideAction } from "@ownbot/core";
import { type Db, insertAuditEvent, loadPolicy, withRunLease } from "@ownbot/db";
import { logEvent } from "../logging/logger.ts";

/**
 * The policy refused an action; nothing ran. The message names the tool and the decision's reason,
 * which names the rule (a Boundaries rule says which, so the bot and the person can act on it).
 */
export class ActionRefusedError extends Error {
  constructor(
    readonly tool: string,
    readonly source: PolicyDecisionSource | "unknown_tool",
    readonly auditId: string,
    readonly reason: string,
  ) {
    super(`action ${tool} refused: ${reason}`);
    this.name = "ActionRefusedError";
  }
}

/** A permit this gateway did not issue, already redeemed, or whose action has ended. */
export class InvalidPermitError extends Error {
  constructor() {
    super("action permit is not valid");
    this.name = "InvalidPermitError";
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export interface ActionGatewayDeps {
  audit: AuditStore;
  policies: PolicySource;
  verify?: (scope: ActionScope) => Promise<void>;
  /** What nothing else decides (ToolPolicyMode); low-level callers keep the fail-closed "rules". */
  mode?: ToolPolicyMode;
  askForEffectsByDefault?: (tool: string) => boolean;
  allowAutomaticSkillLearning?: boolean;
  /** Auto-review and pre_approved rules ask it; without one a review fails closed (needs approval). */
  reviewer?: Reviewer;
}

/** What a rule can see of an action, from the scope and the server's description of it. */
function policyContext(scope: ActionScope, action: ActionCheck): PolicyContext {
  const { host, server, composioToolkit, secretName, secretOrigin } = action.target;
  const path = action.policyPath ?? action.target.path;
  return {
    tool: action.tool,
    intent: action.intent,
    initiator: scope.initiator,
    botId: scope.botId,
    userId: scope.userId,
    ...(host !== undefined ? { host } : {}),
    ...(server !== undefined ? { server } : {}),
    ...(composioToolkit !== undefined ? { composioToolkit } : {}),
    ...(secretName !== undefined && secretOrigin !== undefined ? { apiKey: { name: secretName, origin: secretOrigin } } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(action.command !== undefined ? { command: action.command } : {}),
    ...(action.nativeProviderTool ? { nativeProviderTool: action.nativeProviderTool } : {}),
    ...(action.tool === RUN_AGENT_TOOL ? ProviderToolQualifierSchema.safeParse(action.target).data : undefined),
  };
}

/**
 * The single way an action runs: evaluate the policy, append the decision to
 * the audit trail and wait for it to commit, and only on "allow" hand the action a permit and run
 * it. A failed execution gets a second row (action.failed) and its error is rethrown as is.
 */
export function createActionGateway(deps: ActionGatewayDeps): ActionGateway {
  // Permits issued and not yet redeemed, for actions still running.
  const live = new WeakSet<ActionPermit>();

  async function decide(scope: ActionScope, action: ActionCheck, review = true): Promise<PolicyDecision> {
    await deps.verify?.(scope);
    // Boundaries and approval rules apply in every mode; the mode decides only what nothing else does.
    const policy = await deps.policies.load({ userId: scope.userId, botId: scope.botId });
    const decision: PolicyDecision = await decideAction({
      policy,
      context: policyContext(scope, action),
      args: action.args,
      mode: deps.mode ?? "rules",
      askForEffectsByDefault: deps.askForEffectsByDefault?.(action.tool),
      allowAutomaticSkillLearning: deps.allowAutomaticSkillLearning ?? false,
      ...(review && deps.reviewer ? { reviewer: deps.reviewer } : {}),
    });
    if (decision.invalidRuleIds.length > 0) {
      logEvent({
        event: "policy.rule_invalid",
        threadId: scope.threadId,
        runId: scope.runId,
        ruleIds: decision.invalidRuleIds,
      });
    }

    return decision;
  }

  function decisionRow(scope: ActionScope, action: ActionCheck, decision: PolicyDecision, approved = false): AuditRecord {
    const effective = approved ? "allow" : decision.decision;
    return {
      userId: scope.userId,
      botId: scope.botId,
      threadId: scope.threadId,
      runId: scope.runId,
      initiatorKind: scope.initiator,
      eventType: "action.decided",
      action: action.tool,
      intent: action.intent,
      decision: effective,
      decisionSource: approved ? "approval" : decision.source,
      ruleId: decision.rule?.id ?? null,
      ruleLabel: decision.rule?.label ?? null,
      reason: decision.reason,
      trialRuleId: decision.trial?.id ?? null,
      trialRuleLabel: decision.trial?.label ?? null,
      carriedOut: effective === "allow",
      decidedEventId: null,
      errorName: null,
      toolCallId: action.toolCallId,
      target: action.target,
    };
  }

  return {
    async allowsPreview(scope, tool) {
      const decision = await decide(scope, { tool, intent: "read", target: {}, args: {}, toolCallId: "" }, false);
      return decision.decision === "allow";
    },
    async check(scope, action) {
      const decision = await decide(scope, action);
      if (decision.decision !== "deny" && decision.decision !== "hand_off") {
        await deps.verify?.(scope);
        return true;
      }
      const { id: auditId } = await deps.audit.append(decisionRow(scope, action, decision));
      return decision.decision === "hand_off" ? { status: "hand_off_required", auditId, reason: decision.reason } : false;
    },

    async govern<TArgs, TResult>(
      scope: ActionScope,
      action: GovernedAction<TArgs, TResult>,
    ): Promise<GovernOutcome<TResult>> {
      const policyDecision = await decide(scope, action);
      // Desktop commands and screen tools have local consent. Stopping has no additional prompt.
      // A policy that explicitly requires web approval still blocks these tools.
      const localDesktopTool = action.tool === USER_COMPUTER_COMMAND_TOOL || action.tool === USER_COMPUTER_STOP_TOOL ||
        action.tool === USER_COMPUTER_SCREENSHOT_TOOL || action.tool === USER_COMPUTER_WINDOWS_TOOL || isUserComputerScreenAction(action.tool);
      const decision = localDesktopTool && policyDecision.decision === "ask"
        ? { ...policyDecision, decision: "deny" as const }
        : policyDecision;
      let target = action.target;
      if (action.prepareTarget && decision.decision !== "deny") {
        try {
          target = await action.prepareTarget();
        } catch (error) {
          await deps.audit.append({ ...decisionRow(scope, action, decision), decision: "deny", decisionSource: "safety",
            reason: "The proposed action could not be verified.", carriedOut: false });
          throw error;
        }
      }
      // An approved call the policy still asks about runs on the approval; a deny or hand-off stands.
      const row = decisionRow(scope, { ...action, target }, decision, decision.decision === "ask" && action.approval !== undefined);
      const effective = row.decision;
      // Committed before anything runs; if it cannot be written, nothing runs (the error surfaces).
      const { id: auditId } = await deps.audit.append(row);

      if (effective === "ask") return { status: "approval_required", auditId };
      if (effective === "hand_off") return { status: "hand_off_required", auditId, reason: decision.reason };
      if (effective === "deny") throw new ActionRefusedError(action.tool, decision.source, auditId, decision.reason);

      await deps.verify?.(scope);
      // The only place a permit is minted (architecture test: packages/runner/src/gateway only).
      const permit = Object.freeze({ auditId }) as unknown as ActionPermit;
      live.add(permit);
      try {
        const result = await action.execute(action.args, permit);
        return { status: "completed", auditId, result };
      } catch (error) {
        try {
          await deps.audit.append({
            ...row,
            eventType: "action.failed",
            decidedEventId: auditId,
            errorName: errorName(error),
          });
        } catch (auditError) {
          logEvent({
            event: "audit.write_failed",
            threadId: scope.threadId,
            runId: scope.runId,
            auditId,
            errorName: errorName(auditError),
          });
        }
        throw error;
      } finally {
        live.delete(permit);
      }
    },

    async refuseUnknownTool(scope, call) {
      await deps.verify?.(scope);
      const { id } = await deps.audit.append({
        userId: scope.userId,
        botId: scope.botId,
        threadId: scope.threadId,
        runId: scope.runId,
        initiatorKind: scope.initiator,
        eventType: "action.decided",
        // The name the model sent, cut like a rule's tool name.
        action: Array.from(call.tool).slice(0, TOOL_NAME_MAX_LENGTH).join(""),
        // No registry entry, so no intent of its own: recorded as the more consequential one.
        intent: "write",
        decision: "deny",
        decisionSource: "unknown_tool",
        ruleId: null,
        ruleLabel: null,
        reason: "No tool of this name exists.",
        trialRuleId: null,
        trialRuleLabel: null,
        carriedOut: false,
        decidedEventId: null,
        errorName: null,
        toolCallId: call.toolCallId,
        target: {},
      });
      return { auditId: id };
    },

    redeem(permit) {
      if (!live.has(permit)) throw new InvalidPermitError();
      live.delete(permit);
    },
  };
}

/** AuditStore on audit_events: one autocommitted insert per row. */
export function createDbAuditStore(db: Db, lease?: RunLease): AuditStore {
  return { append: (record) => lease ? withRunLease(db, lease, record, (tx) => insertAuditEvent(tx, record), { allowStop: record.eventType === "action.failed" }) : insertAuditEvent(db, record) };
}

export function createRunLeaseGuard(db: Db, lease: RunLease): (scope: ActionScope) => Promise<void> {
  return (scope) => withRunLease(db, lease, scope, async () => {});
}

/** PolicySource on the database: Boundaries, settings, team rules, and the user's own rules and preferences. */
export function createDbPolicySource(db: Db): PolicySource {
  return { load: (scope) => loadPolicy(db, scope) };
}
