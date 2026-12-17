import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { DEFAULT_APPROVAL_PREFERENCES } from "@ownbot/contracts";
import { createDb, type DatabaseHandle } from "./client.ts";
import { type AuditEventInput, insertAuditEvent, listAuditEvents } from "./repos/audit.ts";
import { createBot } from "./repos/bots.ts";
import { allowToolForBot, deleteBotAllowRule, insertPolicyRule, listBotAllowRules, loadPolicy } from "./repos/policy.ts";
import { deleteUsersByIds } from "./repos/users.ts";
import { auditEvents, policyRules, users } from "./schema.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
const runTag = `${process.pid}-${Date.now()}`;

/** SQLSTATE and constraint of a rejected statement (drizzle wraps the postgres error in `cause`). */
async function rejection(statement: PromiseLike<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await statement;
  } catch (error) {
    const cause = (error as { cause?: { code?: string; constraint_name?: string } }).cause;
    return { code: cause?.code, constraint: cause?.constraint_name };
  }
  throw new Error("statement was not rejected");
}

describe.skipIf(!enabled)("policy rules and audit events repos", () => {
  let handle: DatabaseHandle;
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const userNone = crypto.randomUUID();
  let botA1: string;
  let botA2: string;
  let botB: string;

  function audit(userId: string, botId: string, overrides: Partial<AuditEventInput> = {}): AuditEventInput {
    return {
      userId,
      botId,
      threadId: null,
      runId: null,
      initiatorKind: "person",
      eventType: "action.decided",
      action: "search",
      intent: "read",
      decision: "deny",
      decisionSource: "default",
      ruleId: null,
      ruleLabel: null,
      carriedOut: false,
      decidedEventId: null,
      errorName: null,
      ...overrides,
    };
  }

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values([
      { id: userA, email: `policy-a-${runTag}@example.com` },
      { id: userB, email: `policy-b-${runTag}@example.com` },
      { id: userNone, email: `policy-none-${runTag}@example.com` },
    ]);
    botA1 = (await createBot(handle.db, { userId: userA, name: "A1" })).id;
    botA2 = (await createBot(handle.db, { userId: userA, name: "A2" })).id;
    botB = (await createBot(handle.db, { userId: userB, name: "B" })).id;
  });

  afterAll(async () => {
    if (!handle) return;
    await deleteUsersByIds(handle.db, [userA, userB, userNone]);
    await handle.close();
  });

  test("a user without rules or settings has no personal rules and the default preferences", async () => {
    const bot = await createBot(handle.db, { userId: userNone, name: "N" });
    const policy = await loadPolicy(handle.db, { userId: userNone, botId: bot.id });
    expect(policy.personalRules).toEqual([]);
    expect(policy.preferences).toEqual(DEFAULT_APPROVAL_PREFERENCES);
  });

  test("a saved provider rule persists an exact, revocable match for its user and bot", async () => {
    const db = handle.db;
    const bot = await createBot(db, { userId: userA, name: "Provider permissions" });
    const scope = { userId: userA, botId: bot.id, tool: "run_agent_tool", label: "Provider tool" };
    const providerTool = { provider: "opencode", providerTool: "webfetch" } as const;
    const created = await allowToolForBot(db, { ...scope, providerTool });
    if (created.status !== "created") throw new Error("Expected a new rule.");

    expect(await allowToolForBot(db, { ...scope, providerTool })).toMatchObject({
      status: "existing", rule: { id: created.rule.id },
    });
    expect(await allowToolForBot(db, { ...scope, providerTool: { ...providerTool, providerTool: "other" } }))
      .toMatchObject({ status: "created" });
    expect(await allowToolForBot(db, { ...scope, providerTool: { ...providerTool, provider: "claude" } }))
      .toMatchObject({ status: "created" });

    const rules = await listBotAllowRules(db, scope);
    expect(rules).toContainEqual(expect.objectContaining({
      id: created.rule.id, match: { tools: ["run_agent_tool"], providerTool },
    }));
    expect((await loadPolicy(db, scope)).personalRules).toContainEqual(expect.objectContaining({
      id: created.rule.id, botId: bot.id, match: { tools: ["run_agent_tool"], providerTool },
    }));
    expect(await listBotAllowRules(db, { userId: userA, botId: botA2 })).toEqual([]);
    expect(await listBotAllowRules(db, { userId: userB, botId: bot.id })).toEqual([]);
    expect(await deleteBotAllowRule(db, { userId: userB, botId: bot.id, ruleId: created.rule.id })).toBe(false);
    for (const { id } of rules) {
      expect(await deleteBotAllowRule(db, { ...scope, ruleId: id })).toBe(true);
    }
    expect(await listBotAllowRules(db, scope)).toEqual([]);
  });

  test("loadPolicy: the user's rules for all bots plus this bot's, never another bot's or user's", async () => {
    const allBots = await insertPolicyRule(handle.db, {
      userId: userA,
      effect: "allow",
      match: { intents: ["read"] },
      label: "A reads",
    });
    const forA1 = await insertPolicyRule(handle.db, {
      userId: userA,
      botId: botA1,
      effect: "deny",
      match: { tools: ["write_file"] },
      label: "A1 never writes files",
    });
    const forA2 = await insertPolicyRule(handle.db, {
      userId: userA,
      botId: botA2,
      effect: "ask",
      match: {},
    });
    const ofB = await insertPolicyRule(handle.db, { userId: userB, effect: "allow", match: {} });

    const ids = async (userId: string, botId: string) =>
      ((await loadPolicy(handle.db, { userId, botId })).personalRules).map((rule) => rule.id).sort();

    expect(await ids(userA, botA1)).toEqual([allBots.id, forA1.id].sort());
    expect(await ids(userA, botA2)).toEqual([allBots.id, forA2.id].sort());
    expect(await ids(userB, botB)).toEqual([ofB.id]);
    // A's id with B's bot (or the reverse) brings in no rule of the other user.
    expect(await ids(userA, botB)).toEqual([allBots.id]);
    expect(await ids(userB, botA1)).toEqual([ofB.id]);

    const policy = await loadPolicy(handle.db, { userId: userA, botId: botA1 });
    expect(policy.personalRules).toContainEqual({
      id: forA1.id,
      label: "A1 never writes files",
      botId: botA1,
      effect: "deny",
      match: { tools: ["write_file"] },
    });
  });

  test("insertPolicyRule refuses a malformed match and stores nothing", async () => {
    const before = await handle.db.select().from(policyRules).where(eq(policyRules.userId, userB));
    for (const match of [{ tools: [] }, { paths: ["/etc"] }, { intents: ["delete"] }]) {
      await expect(
        insertPolicyRule(handle.db, { userId: userB, effect: "deny", match: match as never }),
      ).rejects.toThrow();
    }
    const after = await handle.db.select().from(policyRules).where(eq(policyRules.userId, userB));
    expect(after).toHaveLength(before.length);
  });

  test("a rule cannot name another user's bot", async () => {
    expect(
      await rejection(
        handle.db.insert(policyRules).values({ userId: userA, botId: botB, effect: "deny", match: {} }),
      ),
    ).toEqual({ code: "23503", constraint: "policy_rules_bot_id_user_id_fk" });
  });

  test("CHECK refuses an unknown effect", async () => {
    expect(
      await rejection(
        handle.db.insert(policyRules).values({ userId: userA, effect: "permit" as never, match: {} }),
      ),
    ).toEqual({ code: "23514", constraint: "policy_rules_effect_check" });
  });

  test("CHECKs refuse an unknown decision, source, event type or initiator, and inconsistent rows", async () => {
    const cases: Array<[Partial<AuditEventInput>, string]> = [
      [{ decision: "maybe" as never }, "audit_events_decision_check"],
      [{ decisionSource: "dry-run" as never }, "audit_events_decision_source_check"],
      // (with a decided id, so only the event type is wrong)
      [{ eventType: "action.succeeded" as never, decidedEventId: crypto.randomUUID() }, "audit_events_event_type_check"],
      [{ initiatorKind: "model" as never }, "audit_events_initiator_kind_check"],
      // Only an allowed action is handed over.
      [{ decision: "deny", carriedOut: true }, "audit_events_carried_out_allowed_check"],
      // A failure row needs its decision row; a decision row has none.
      [{ eventType: "action.failed", decision: "allow", carriedOut: true }, "audit_events_decided_event_check"],
      [{ runId: crypto.randomUUID(), threadId: null }, "audit_events_run_has_thread_check"],
      // A tool call id needs its run; a target is an object; an answer allows or denies.
      [{ toolCallId: "call-1" }, "audit_events_tool_call_has_run_check"],
      [{ target: "SENTINEL" as never }, "audit_events_target_object_check"],
      [{ target: ["SENTINEL"] as never }, "audit_events_target_object_check"],
      [
        { eventType: "action.approved", decision: "deny", decidedEventId: crypto.randomUUID() },
        "audit_events_answer_decision_check",
      ],
      [
        { eventType: "action.rejected", decision: "allow", decidedEventId: crypto.randomUUID() },
        "audit_events_answer_decision_check",
      ],
      // An answer points at the decision it answers.
      [{ eventType: "action.approved", decision: "allow" }, "audit_events_decided_event_check"],
    ];
    for (const [overrides, constraint] of cases) {
      expect(await rejection(handle.db.insert(auditEvents).values(audit(userA, botA1, overrides)))).toEqual({
        code: "23514",
        constraint,
      });
    }
  });

  test("insertAuditEvent / listAuditEvents: a user reads only their own trail, newest first", async () => {
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const decided = await insertAuditEvent(
      handle.db,
      audit(userA, botA1, { threadId, runId, decision: "allow", decisionSource: "allow", carriedOut: true }),
    );
    const failed = await insertAuditEvent(
      handle.db,
      audit(userA, botA1, {
        threadId,
        runId,
        eventType: "action.failed",
        decision: "allow",
        decisionSource: "allow",
        carriedOut: true,
        decidedEventId: decided.id,
        errorName: "TypeError",
      }),
    );
    const ofB = await insertAuditEvent(handle.db, audit(userB, botB, { threadId, runId }));

    const aRun = await listAuditEvents(handle.db, { userId: userA, run: { threadId, runId } });
    expect(aRun.map((row) => row.id)).toEqual([failed.id, decided.id]);
    expect(aRun[0]).toMatchObject({ decidedEventId: decided.id, errorName: "TypeError" });

    const aAll = await listAuditEvents(handle.db, { userId: userA });
    expect(aAll.map((row) => row.id)).not.toContain(ofB.id);
    expect(aAll.every((row) => row.userId === userA)).toBe(true);

    const bRun = await listAuditEvents(handle.db, { userId: userB, run: { threadId, runId } });
    expect(bRun.map((row) => row.id)).toEqual([ofB.id]);

    expect(await listAuditEvents(handle.db, { userId: userA, limit: 1 })).toHaveLength(1);
  });

  test("a failure row cannot point at a decision that does not exist", async () => {
    expect(
      await rejection(
        handle.db.insert(auditEvents).values(
          audit(userA, botA1, {
            eventType: "action.failed",
            decision: "allow",
            decisionSource: "allow",
            carriedOut: true,
            decidedEventId: crypto.randomUUID(),
          }),
        ),
      ),
    ).toEqual({ code: "23503", constraint: "audit_events_decided_event_id_fk" });
  });

  test("tool call id and target are stored and listed; target values are cut to 512 code points", async () => {
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const long = "🧭".repeat(600);
    const { id } = await insertAuditEvent(
      handle.db,
      audit(userA, botA1, {
        threadId,
        runId,
        toolCallId: "call_rename_1",
        action: "rename_thread",
        intent: "write",
        target: { threadId: long },
      }),
    );
    const plain = await insertAuditEvent(handle.db, audit(userA, botA1, { threadId, runId }));

    const rows = await listAuditEvents(handle.db, { userId: userA, run: { threadId, runId } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(id)).toMatchObject({ toolCallId: "call_rename_1", target: { threadId: "🧭".repeat(512) } });
    expect(Array.from((byId.get(id)!.target as { threadId: string }).threadId)).toHaveLength(512);
    expect(byId.get(plain.id)).toMatchObject({ toolCallId: null, target: {} });
  });

  test("a target with any other key, or a non-string value, is refused and nothing is written", async () => {
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const sentinel = "SENTINEL-target-secret";
    for (const target of [
      { args: sentinel },
      { threadId, text: sentinel },
      { threadId: 42 },
    ] as never[]) {
      await expect(insertAuditEvent(handle.db, audit(userA, botA1, { threadId, runId, target }))).rejects.toThrow();
    }
    expect(await listAuditEvents(handle.db, { userId: userA, run: { threadId, runId } })).toEqual([]);
  });

  test("an approval or a rejection points at the ask decision it answers", async () => {
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const base = { threadId, runId, toolCallId: "call-1", action: "rename_thread", intent: "write" as const };
    const asked = await insertAuditEvent(
      handle.db,
      audit(userA, botA1, { ...base, decision: "ask", decisionSource: "ask", target: { threadId } }),
    );
    const approved = await insertAuditEvent(
      handle.db,
      audit(userA, botA1, { ...base, eventType: "action.approved", decision: "allow", decisionSource: "ask", decidedEventId: asked.id }),
    );
    const rejected = await insertAuditEvent(
      handle.db,
      audit(userA, botA1, { ...base, eventType: "action.rejected", decision: "deny", decisionSource: "ask", decidedEventId: asked.id }),
    );
    const unknown = await insertAuditEvent(
      handle.db,
      audit(userA, botA1, { ...base, toolCallId: "call-2", action: "no_such_tool", decisionSource: "unknown_tool" }),
    );

    const rows = await listAuditEvents(handle.db, { userId: userA, run: { threadId, runId } });
    expect(new Set(rows.map((row) => row.id))).toEqual(new Set([asked.id, approved.id, rejected.id, unknown.id]));
    expect(rows.find((row) => row.id === approved.id)).toMatchObject({
      eventType: "action.approved",
      decision: "allow",
      carriedOut: false,
      decidedEventId: asked.id,
    });
    expect(rows.find((row) => row.id === unknown.id)).toMatchObject({ decision: "deny", decisionSource: "unknown_tool" });
    expect(await listAuditEvents(handle.db, { userId: userB, run: { threadId, runId } })).toEqual([]);
  });
});
