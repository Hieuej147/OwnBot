import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import type { ActionPermit, ActionScope, AuditRecord, AuditStore, GovernedAction } from "@ownbot/adapter-kit";
import { type Policy, type PolicyRule, defaultPolicy } from "@ownbot/contracts";
import { captureLogs } from "../logging/memory-sink.ts";
import { ActionRefusedError, InvalidPermitError, createActionGateway } from "./gateway.ts";
import { toolPolicyMode } from "./mode.ts";

const scope: ActionScope = {
  userId: "00000000-0000-4000-8000-000000000001",
  botId: "00000000-0000-4000-8000-000000000002",
  threadId: "00000000-0000-4000-8000-000000000003",
  runId: "00000000-0000-4000-8000-000000000004",
  initiator: "person",
};

const rule = (id: string, effect: string, match: unknown = {}): PolicyRule => ({ id, label: `rule ${id}`, botId: null, effect, match });

/** An audit store that keeps rows in memory; `fail` makes the next appends reject. */
function memoryAudit() {
  const rows: Array<AuditRecord & { id: string }> = [];
  const state = { fail: 0 };
  const store: AuditStore = {
    async append(record) {
      if (state.fail > 0) {
        state.fail -= 1;
        throw new Error("audit store down");
      }
      const id = `audit-${rows.length + 1}`;
      rows.push({ ...record, id });
      return { id };
    },
  };
  return { rows, state, store };
}

function setup(policy: Policy) {
  const audit = memoryAudit();
  const gateway = createActionGateway({ audit: audit.store, policies: { load: async () => policy } });
  return { audit, gateway };
}

function tool<TResult>(
  execute: (args: { query: string }, permit: ActionPermit) => Promise<TResult>,
): GovernedAction<{ query: string }, TResult> {
  return { tool: "search", intent: "read", toolCallId: null, target: {}, args: { query: "q" }, execute: vi.fn(execute) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("govern()", () => {
  test("deployment defaults to always-allow; invalid mode fails configuration", () => {
    expect(toolPolicyMode({})).toBe("always_allow");
    expect(toolPolicyMode({ TOOL_POLICY_MODE: "rules" })).toBe("rules");
    expect(() => toolPolicyMode({ TOOL_POLICY_MODE: "allow_typo" })).toThrow("TOOL_POLICY_MODE");
  });

  test("always-allow: with nothing configured every action runs, audited as the default before it runs", async () => {
    const audit = memoryAudit();
    const load = vi.fn(async () => defaultPolicy());
    const gateway = createActionGateway({ audit: audit.store, policies: { load }, mode: "always_allow" });
    const action = tool(async (_args, permit) => {
      expect(audit.rows).toEqual([expect.objectContaining({ decision: "allow", decisionSource: "default", ruleId: null })]);
      gateway.redeem(permit);
      return "ran";
    });
    expect(await gateway.govern(scope, action)).toMatchObject({ status: "completed", result: "ran" });
    // Boundaries and approval rules apply in every mode: the policy is always read.
    expect(load).toHaveBeenCalledWith({ userId: scope.userId, botId: scope.botId });
    await gateway.refuseUnknownTool(scope, { tool: "missing", toolCallId: "unknown" });
    expect(audit.rows.at(-1)).toMatchObject({ decision: "deny", decisionSource: "unknown_tool" });
    audit.state.fail = 1;
    await expect(gateway.govern(scope, action)).rejects.toThrow("audit store down");
    expect(action.execute).toHaveBeenCalledTimes(1);
  });
  test.each([
    ["no rule matching", defaultPolicy({ personalRules: [rule("a", "allow", { tools: ["write_file"] })] }), "default"],
    ["a deny matching (with an allow too)", defaultPolicy({ personalRules: [rule("a", "allow"), rule("d", "deny")] }), "rule"],
  ] as const)("%s → ActionRefusedError, nothing runs, one row carried_out false", async (_label, policy, source) => {
    const { audit, gateway } = setup(policy);
    const action = tool(async () => "ran");

    const refused = await gateway.govern(scope, action).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(ActionRefusedError);
    expect(refused).toMatchObject({ tool: "search", source, auditId: "audit-1" });
    expect(action.execute).not.toHaveBeenCalled();
    expect(audit.rows).toEqual([
      expect.objectContaining({
        eventType: "action.decided",
        decision: "deny",
        decisionSource: source,
        carriedOut: false,
      }),
    ]);
  });

  test("ask → approval_required, nothing runs", async () => {
    const { audit, gateway } = setup(defaultPolicy({ personalRules: [rule("a", "allow"), rule("k", "ask")] }));
    const action = tool(async () => "ran");

    expect(await gateway.govern(scope, action)).toEqual({ status: "approval_required", auditId: "audit-1" });
    expect(action.execute).not.toHaveBeenCalled();
    expect(audit.rows).toEqual([
      expect.objectContaining({ decision: "ask", decisionSource: "rule", ruleId: "k", carriedOut: false }),
    ]);
  });

  test("ask with an approval → runs; the row is allow from approval, under the ask rule", async () => {
    const { audit, gateway } = setup(defaultPolicy({ personalRules: [rule("a", "allow"), rule("k", "ask")] }));
    const action = { ...tool(async () => "ran"), approval: { auditId: "approved-1" } };

    expect(await gateway.govern(scope, action)).toEqual({ status: "completed", auditId: "audit-1", result: "ran" });
    expect(action.execute).toHaveBeenCalledTimes(1);
    expect(audit.rows).toEqual([
      expect.objectContaining({
        eventType: "action.decided",
        decision: "allow",
        decisionSource: "approval",
        ruleId: "k",
        carriedOut: true,
        decidedEventId: null,
      }),
    ]);
  });

  test.each([
    ["a deny added after the approval", defaultPolicy({ personalRules: [rule("k", "ask"), rule("d", "deny")] }), "rule"],
    ["no rule any more", defaultPolicy(), "default"],
  ] as const)("an approval never overrides a refusal: %s", async (_label, policy, source) => {
    const { audit, gateway } = setup(policy);
    const action = { ...tool(async () => "ran"), approval: { auditId: "approved-1" } };

    await expect(gateway.govern(scope, action)).rejects.toMatchObject({ name: "ActionRefusedError", source });
    expect(action.execute).not.toHaveBeenCalled();
    expect(audit.rows).toEqual([expect.objectContaining({ decision: "deny", decisionSource: source, carriedOut: false })]);
  });

  test("an approved call the policy now allows is recorded as a plain allow", async () => {
    const { audit, gateway } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }));
    const action = { ...tool(async () => "ran"), approval: { auditId: "approved-1" } };

    expect(await gateway.govern(scope, action)).toMatchObject({ status: "completed" });
    expect(audit.rows).toEqual([expect.objectContaining({ decision: "allow", decisionSource: "rule", carriedOut: true })]);
  });

  test("allow → the decision row exists before execute runs, which gets the same args and a permit", async () => {
    const { audit, gateway } = setup(defaultPolicy({ personalRules: [rule("a", "allow", { tools: ["search"] })] }));
    const action = tool(async (args, permit) => {
      expect(audit.rows).toHaveLength(1);
      expect(permit.auditId).toBe("audit-1");
      gateway.redeem(permit);
      return `found ${args.query}`;
    });

    expect(await gateway.govern(scope, action)).toEqual({ status: "completed", auditId: "audit-1", result: "found q" });
    expect(vi.mocked(action.execute).mock.calls[0]![0]).toBe(action.args);
    expect(audit.rows).toEqual([
      {
        id: "audit-1",
        userId: scope.userId,
        botId: scope.botId,
        threadId: scope.threadId,
        runId: scope.runId,
        initiatorKind: "person",
        eventType: "action.decided",
        action: "search",
        intent: "read",
        decision: "allow",
        decisionSource: "rule",
        ruleId: "a",
        ruleLabel: "rule a",
        reason: "A rule allows this kind of action.",
        trialRuleId: null,
        trialRuleLabel: null,
        carriedOut: true,
        decidedEventId: null,
        errorName: null,
        toolCallId: null,
        target: {},
      },
    ]);
  });

  test("the tool call id and the target go on the decision row and on the failure row", async () => {
    const { audit, gateway } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }));
    const action = { ...tool(async () => Promise.reject(new Error("x"))), toolCallId: "call-7", target: { threadId: "t-1" } };

    await expect(gateway.govern(scope, action)).rejects.toThrow("x");
    expect(audit.rows.map(({ eventType, toolCallId, target }) => ({ eventType, toolCallId, target }))).toEqual([
      { eventType: "action.decided", toolCallId: "call-7", target: { threadId: "t-1" } },
      { eventType: "action.failed", toolCallId: "call-7", target: { threadId: "t-1" } },
    ]);
  });

  test("refuseUnknownTool → one deny/unknown_tool row with the name cut to 128 code points, whatever the policy", async () => {
    const { audit, gateway } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }));
    const name = "ổ".repeat(130);

    expect(await gateway.refuseUnknownTool(scope, { tool: name, toolCallId: "call-u" })).toEqual({ auditId: "audit-1" });
    expect(audit.rows).toEqual([
      expect.objectContaining({
        eventType: "action.decided",
        action: "ổ".repeat(128),
        intent: "write",
        decision: "deny",
        decisionSource: "unknown_tool",
        ruleId: null,
        carriedOut: false,
        toolCallId: "call-u",
        target: {},
      }),
    ]);
  });

  test("a throwing tool → action.decided + action.failed, and the original error surfaces", async () => {
    const { audit, gateway } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }));
    const boom = new RangeError("tool exploded");

    await expect(gateway.govern(scope, tool(async () => Promise.reject(boom)))).rejects.toBe(boom);
    expect(audit.rows.map((row) => row.eventType)).toEqual(["action.decided", "action.failed"]);
    expect(audit.rows[1]).toMatchObject({
      decision: "allow",
      carriedOut: true,
      decidedEventId: "audit-1",
      errorName: "RangeError",
    });
  });

  test("the decision row cannot be written → nothing runs and the store error surfaces", async () => {
    const { audit, gateway } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }));
    audit.state.fail = 1;
    const action = tool(async () => "ran");

    await expect(gateway.govern(scope, action)).rejects.toThrow("audit store down");
    expect(action.execute).not.toHaveBeenCalled();
  });

  test("the failure row cannot be written → logged as metadata, the tool error still surfaces", async () => {
    const logs = captureLogs();
    onTestFinished(() => logs.restore());
    const { audit, gateway } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }));
    const boom = new Error("tool exploded");

    await expect(
      gateway.govern(
        scope,
        tool(async () => {
          audit.state.fail = 1;
          throw boom;
        }),
      ),
    ).rejects.toBe(boom);
    expect(logs.events).toEqual([
      { event: "audit.write_failed", threadId: scope.threadId, runId: scope.runId, auditId: "audit-1", errorName: "Error" },
    ]);
  });

  test("a Boundaries rule refuses in any mode, names itself to the bot, and sees run_command's command line", async () => {
    const boundaries = { mode: "enforce" as const, rules: [{ id: "b1", label: "No rm -rf", expression: 'contains(command, "rm -rf")' }] };
    const audit = memoryAudit();
    const gateway = createActionGateway({ audit: audit.store, policies: { load: async () => defaultPolicy({ boundaries, personalRules: [rule("a", "allow")] }) }, mode: "always_allow" });
    const command = { ...tool(async () => "ran"), tool: "run_command", intent: "write" as const, command: "rm -rf /workspace" };

    const refused = await gateway.govern(scope, command).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ActionRefusedError);
    expect((refused as Error).message).toContain('"No rm -rf"');
    expect(command.execute).not.toHaveBeenCalled();
    expect(audit.rows).toEqual([expect.objectContaining({ decision: "deny", decisionSource: "boundary", ruleId: "b1", ruleLabel: "No rm -rf", carriedOut: false })]);
    // The command line is never written to the trail.
    expect(JSON.stringify(audit.rows)).not.toContain("rm -rf /workspace");
  });

  test("Trial mode: a matching Boundaries rule is noted on the row and the action runs", async () => {
    const boundaries = { mode: "trial" as const, rules: [{ id: "b1", label: "No search", expression: 'tool.name == "search"' }] };
    const audit = memoryAudit();
    const gateway = createActionGateway({ audit: audit.store, policies: { load: async () => defaultPolicy({ boundaries }) }, mode: "always_allow" });
    expect(await gateway.govern(scope, tool(async () => "ran"))).toMatchObject({ status: "completed", result: "ran" });
    expect(audit.rows).toEqual([expect.objectContaining({ decision: "allow", decisionSource: "default", trialRuleId: "b1", trialRuleLabel: "No search", carriedOut: true })]);
  });

  test("hand_off → hand_off_required with the reason, nothing runs, and an approval never runs it", async () => {
    const { audit, gateway } = setup(defaultPolicy({ personalRules: [rule("h", "hand_off")] }));
    const action = tool(async () => "ran");
    expect(await gateway.govern(scope, action)).toEqual({ status: "hand_off_required", auditId: "audit-1", reason: "A rule hands this kind of action to the person." });
    expect(await gateway.govern(scope, { ...action, approval: { auditId: "approved-1" } })).toMatchObject({ status: "hand_off_required" });
    expect(action.execute).not.toHaveBeenCalled();
    expect(audit.rows.map((row) => [row.decision, row.decisionSource, row.carriedOut])).toEqual([["hand_off", "rule", false], ["hand_off", "rule", false]]);
  });

  test("auto-review asks the gateway's reviewer with the call's arguments; without one it fails closed", async () => {
    const policy = defaultPolicy({ preferences: { askBeforeChanges: false, autoReview: true, sandboxCommands: "ask" } });
    const reviewer = vi.fn(async () => ({ verdict: "needs_approval" as const, preApproved: false, reason: "Not what was asked.", safety: "none" as const, failedClosed: false }));
    const audit = memoryAudit();
    const gateway = createActionGateway({ audit: audit.store, policies: { load: async () => policy }, mode: "always_allow", reviewer });
    const write = { ...tool(async () => "ran"), intent: "write" as const };
    expect(await gateway.govern(scope, write)).toMatchObject({ status: "approval_required" });
    expect(reviewer).toHaveBeenCalledWith(expect.objectContaining({ args: { query: "q" }, rule: null }));
    expect(audit.rows.at(-1)).toMatchObject({ decision: "ask", decisionSource: "auto_review", reason: "Not what was asked." });

    const blind = setup(policy);
    expect(await blind.gateway.govern(scope, write)).toMatchObject({ status: "approval_required" });
  });

  test("invalid rules are logged by id only", async () => {
    const logs = captureLogs();
    onTestFinished(() => logs.restore());
    const { gateway } = setup(defaultPolicy({ personalRules: [rule("a", "allow"), rule("b", "allow", { tools: [] })] }));

    await gateway.govern(scope, tool(async () => "ran"));
    expect(logs.events).toEqual([
      { event: "policy.rule_invalid", threadId: scope.threadId, runId: scope.runId, ruleIds: ["b"] },
    ]);
  });
});

describe("redeem()", () => {
  test("a permit is redeemed once; a second time throws", async () => {
    const { gateway } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }));
    await gateway.govern(
      scope,
      tool(async (_args, permit) => {
        gateway.redeem(permit);
        expect(() => gateway.redeem(permit)).toThrow(InvalidPermitError);
      }),
    );
  });

  test("a permit is dead once its action ended, even if never redeemed", async () => {
    const { gateway } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }));
    let leaked: ActionPermit | undefined;
    await gateway.govern(
      scope,
      tool(async (_args, permit) => {
        leaked = permit;
      }),
    );
    expect(() => gateway.redeem(leaked!)).toThrow(InvalidPermitError);
  });

  test("a forged permit, or one from another gateway, is refused", async () => {
    const { gateway } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }));
    const other = setup(defaultPolicy({ personalRules: [rule("a", "allow")] })).gateway;
    expect(() => gateway.redeem({ auditId: "audit-1" } as unknown as ActionPermit)).toThrow(InvalidPermitError);
    await other.govern(
      scope,
      tool(async (_args, permit) => {
        expect(() => gateway.redeem(permit)).toThrow(InvalidPermitError);
      }),
    );
  });
});
