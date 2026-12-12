import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vitest";
import type { BaseEvent } from "@ag-ui/core";
import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import {
  AUDIT_EXPORT_TRUNCATED_HEADER,
  ApprovalInboxSchema,
  ApprovalsResponseSchema,
  AuditListSchema,
  BoundariesResponseSchema,
  BoundaryDryRunResponseSchema,
  TeamApprovalsResponseSchema,
} from "@ownbot/contracts";
import { auditEvents, externalEffects, getThreadForUser, insertAuditEvent, insertPolicyRule, runInterrupts } from "@ownbot/db";
import { type ScratchDatabase, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { type AgentHarness, asUser, createAgentHarness, seededBotId, postRun, readSseEvents, runBody, seedActor, signInAs } from "./harness.ts";
import { type ScriptedStep, scriptTurns } from "../fixtures/scripted-turns.ts";

/**
 * GOV1 end to end through the HTTP routes, the real executor and the model emulator: Admin →
 * Boundaries (Enforce, Trial, Test first), Approvals (team and personal layers, Waiting for you,
 * hand-off), and Audit (views, the admin trail, CSV). Boundaries and team settings are the whole
 * deployment's, so this file runs on a scratch database of its own and never touches other files'.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
type Finished = BaseEvent & { outcome?: { type: string; interrupts?: Array<{ id: string; metadata?: unknown }> } };
type Result = BaseEvent & { toolCallId: string; content: string };

const TIME: ScriptedStep = { response: { kind: "tool-calls", calls: [{ id: "call_time", name: "get_current_time", arguments: "{}" }] } };
const RENAME: ScriptedStep = { response: { kind: "tool-calls", calls: [{ id: "call_rename", name: "rename_thread", arguments: '{"title":"Kế hoạch"}' }] } };
const answer = (text: string): ScriptedStep => ({ response: { kind: "stream", chunks: [text] } });

describe.skipIf(!enabled)("governance API (GOV1)", () => {
  let scratch: ScratchDatabase;
  let admin: string;
  let member: string;
  let other: string;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
    admin = await seedActor(scratch.handle.db);
    await signInAs(scratch.handle.db, admin, "admin");
    member = await seedActor(scratch.handle.db);
    other = await seedActor(scratch.handle.db);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  async function harnessWith(steps: ScriptedStep[]): Promise<AgentHarness> {
    const emulator = scriptTurns(steps);
    const harness = createAgentHarness({
      database: scratch.handle,
      runtime: framesOf(emulator.runtime({ model: "emulator", timeoutMs: 5000 })),
    });
    onTestFinished(async () => { await harness.close(); await emulator.stop(); });
    return harness;
  }
  const api = async (harness: AgentHarness, userId: string, method: string, path: string, body?: unknown) => {
    const response = await harness.app.request(path, {
      method,
      headers: { ...asUser(userId), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text && response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : undefined };
  };
  async function chat(harness: AgentHarness, userId: string, threadId: string) {
    const response = await postRun(harness.app, { userId, body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Làm đi" }] }) });
    expect(response.status).toBe(200);
    return readSseEvents(response);
  }
  const resultOf = (frames: BaseEvent[]) => frames.find((frame) => frame.type === "TOOL_CALL_RESULT") as Result | undefined;
  const auditOf = (userId: string, threadId: string) =>
    scratch.handle.db.select().from(auditEvents).where(and(eq(auditEvents.userId, userId), eq(auditEvents.threadId, threadId)));

  test("only an administrator reaches Admin → Boundaries, Approvals and Audit", async () => {
    const harness = await harnessWith([]);
    for (const path of ["/api/admin/boundaries", "/api/admin/approvals", "/api/admin/audit"]) {
      expect(await api(harness, member, "GET", path)).toMatchObject({ status: 403, body: { error: "forbidden" } });
      expect((await api(harness, admin, "GET", path)).status).toBe(200);
    }
    expect((await api(harness, member, "POST", "/api/admin/boundaries/rules", { label: "x", expression: "true" })).status).toBe(403);
    expect(BoundariesResponseSchema.parse((await api(harness, admin, "GET", "/api/admin/boundaries")).body).rules).toEqual([]);
  });

  test("Boundaries: a broken expression is never saved; Enforce refuses before the tool runs, Trial only notes it, and the rule is named", async () => {
    const harness = await harnessWith([TIME, answer("Không xem được."), TIME, answer("10 giờ.")]);
    const broken = await api(harness, admin, "POST", "/api/admin/boundaries/rules", { label: "Broken", expression: "tool.name +" });
    expect(broken).toMatchObject({ status: 400, body: { error: "invalid_expression", reason: expect.any(String) } });
    const notBoolean = await api(harness, admin, "POST", "/api/admin/boundaries/rules", { label: "Text", expression: "tool.name" });
    expect(notBoolean.status).toBe(400);

    const created = await api(harness, admin, "POST", "/api/admin/boundaries/rules", { label: "No clock for the member", expression: `tool.name == "get_current_time" && actor.id == "${member}"` });
    expect(created.status).toBe(201);
    const ruleId = created.body.rule.id as string;

    const refusedThread = crypto.randomUUID();
    const refused = await chat(harness, member, refusedThread);
    expect(resultOf(refused)?.content).toMatch(/^action get_current_time refused: /);
    expect(await auditOf(member, refusedThread)).toEqual([
      expect.objectContaining({ eventType: "action.decided", decision: "deny", decisionSource: "boundary", ruleId, ruleLabel: "No clock for the member", carriedOut: false }),
    ]);

    expect((await api(harness, admin, "PUT", "/api/admin/boundaries/mode", { mode: "trial" })).body).toMatchObject({ mode: "trial" });
    const trialThread = crypto.randomUUID();
    const ran = await chat(harness, member, trialThread);
    expect(JSON.parse(resultOf(ran)!.content)).toEqual(expect.any(Object));
    expect(await auditOf(member, trialThread)).toEqual([
      expect.objectContaining({ decision: "allow", carriedOut: true, trialRuleId: ruleId, trialRuleLabel: "No clock for the member" }),
    ]);
    const trial = AuditListSchema.parse((await api(harness, member, "GET", "/api/audit?view=trial")).body);
    expect(trial.events.map((row) => [row.threadId, row.trialRuleLabel])).toEqual([[trialThread, "No clock for the member"]]);
    const blocked = AuditListSchema.parse((await api(harness, member, "GET", "/api/audit?view=blocked")).body);
    expect(blocked.events.map((row) => [row.threadId, row.decisionSource, row.ruleLabel])).toEqual([[refusedThread, "boundary", "No clock for the member"]]);

    // Test first: replays what was recorded, saves nothing.
    const dry = BoundaryDryRunResponseSchema.parse((await api(harness, admin, "POST", "/api/admin/boundaries/dry-run", { expression: `tool.name == "get_current_time" && actor.id == "${member}"` })).body);
    expect(dry).toMatchObject({ broken: false, wouldRefuse: 2 });
    expect(dry.checked).toBeGreaterThanOrEqual(2);
    expect(BoundaryDryRunResponseSchema.parse((await api(harness, admin, "POST", "/api/admin/boundaries/dry-run", { expression: '"x"' })).body).broken).toBe(true);

    expect((await api(harness, admin, "PUT", "/api/admin/boundaries/mode", { mode: "enforce" })).status).toBe(200);
    expect((await api(harness, admin, "DELETE", `/api/admin/boundaries/rules/${ruleId}`)).status).toBe(204);
    expect(await api(harness, admin, "DELETE", `/api/admin/boundaries/rules/${ruleId}`)).toMatchObject({ status: 404, body: { error: "not_found" } });
  });

  test("Approvals: a team rule is locked for members and outranks a looser personal one; members' rules can be switched off", async () => {
    const harness = await harnessWith([]);
    const teamRule = await api(harness, admin, "POST", "/api/admin/approvals/rules", { label: "Ask before renaming", effect: "ask", match: { tools: ["rename_thread"] } });
    expect(teamRule.status).toBe(201);
    onTestFinished(async () => { await api(harness, admin, "DELETE", `/api/admin/approvals/rules/${teamRule.body.rule.id}`); });
    expect(TeamApprovalsResponseSchema.parse((await api(harness, admin, "GET", "/api/admin/approvals")).body).teamRules.map((rule) => rule.id)).toEqual([teamRule.body.rule.id]);

    const mine = await api(harness, member, "POST", "/api/approvals/rules", { effect: "allow", match: { tools: ["rename_thread"] } });
    expect(mine.status).toBe(201);
    const seen = ApprovalsResponseSchema.parse((await api(harness, member, "GET", "/api/approvals")).body);
    expect(seen.teamRules.map((rule) => rule.effect)).toEqual(["ask"]);
    expect(seen.rules.map((rule) => rule.id)).toContain(mine.body.rule.id);
    // A member never changes a team rule: it is not theirs.
    expect((await api(harness, member, "PATCH", `/api/approvals/rules/${teamRule.body.rule.id}`, { effect: "allow" })).status).toBe(404);
    expect((await api(harness, member, "DELETE", `/api/approvals/rules/${teamRule.body.rule.id}`)).status).toBe(404);
    // Another person never sees or changes this member's rule.
    expect((await api(harness, other, "DELETE", `/api/approvals/rules/${mine.body.rule.id}`)).status).toBe(404);

    expect((await api(harness, admin, "PATCH", "/api/admin/approvals/settings", { memberRules: false })).body).toMatchObject({ team: { memberRules: false } });
    onTestFinished(async () => { await api(harness, admin, "PATCH", "/api/admin/approvals/settings", { memberRules: true }); });
    expect(await api(harness, member, "POST", "/api/approvals/rules", { effect: "allow", match: { tools: ["get_current_time"] } })).toMatchObject({ status: 409, body: { error: "member_rules_off" } });

    const preferences = await api(harness, member, "PATCH", "/api/approvals/preferences", { askBeforeChanges: true, sandboxCommands: "never" });
    expect(preferences.body).toEqual({ preferences: { askBeforeChanges: true, autoReview: false, sandboxCommands: "never" } });
    expect((await api(harness, member, "PATCH", "/api/approvals/preferences", {})).status).toBe(400);
    expect((await api(harness, member, "PATCH", "/api/approvals/preferences", { askBeforeChanges: false, sandboxCommands: "ask" })).status).toBe(200);
  });

  test("Waiting for you: Allow once from the inbox runs the call; only its owner sees or answers it", async () => {
    const harness = await harnessWith([RENAME, answer("Đã đổi tên.")]);
    const rule = await insertPolicyRule(scratch.handle.db, { userId: member, effect: "ask", match: { tools: ["rename_thread"] }, label: "test: ask before renaming" });
    onTestFinished(async () => { await api(harness, member, "DELETE", `/api/approvals/rules/${rule.id}`); });
    const threadId = crypto.randomUUID();
    const asked = await chat(harness, member, threadId);
    expect((asked.at(-1) as Finished).outcome?.type).toBe("interrupt");

    const inbox = ApprovalInboxSchema.parse((await api(harness, member, "GET", "/api/approvals/inbox")).body);
    const item = inbox.items.find((entry) => entry.threadId === threadId)!;
    expect(item).toMatchObject({ kind: "approval_required", toolName: "rename_thread", botId: await seededBotId(harness.app, member) });
    expect(ApprovalInboxSchema.parse((await api(harness, other, "GET", "/api/approvals/inbox")).body).items).toEqual([]);
    expect(await api(harness, other, "POST", `/api/approvals/inbox/${item.interruptId}/answer`, { approved: true })).toMatchObject({ status: 404, body: { error: "not_found" } });
    expect((await api(harness, member, "POST", `/api/approvals/inbox/${item.interruptId}/answer`, { approved: true, note: "x" })).status).toBe(400);

    expect((await api(harness, member, "POST", `/api/approvals/inbox/${item.interruptId}/answer`, { approved: true })).status).toBe(202);
    await harness.runs.drain();
    expect((await getThreadForUser(scratch.handle.db, { threadId, userId: member }))?.title).toBe("Kế hoạch");
    expect(ApprovalInboxSchema.parse((await api(harness, member, "GET", "/api/approvals/inbox")).body).items.filter((entry) => entry.threadId === threadId)).toEqual([]);
    expect((await api(harness, member, "POST", `/api/approvals/inbox/${item.interruptId}/answer`, { approved: true })).status).toBe(404);
  });

  test("hand off: the bot never acts; 'I did it myself' ends the call denied with the person's answer recorded", async () => {
    const harness = await harnessWith([RENAME, answer("Bạn đã tự đổi tên.")]);
    const rule = await insertPolicyRule(scratch.handle.db, { userId: member, effect: "hand_off", match: { tools: ["rename_thread"] }, label: "Renaming is mine" });
    onTestFinished(async () => { await api(harness, member, "DELETE", `/api/approvals/rules/${rule.id}`); });
    const threadId = crypto.randomUUID();
    const asked = await chat(harness, member, threadId);
    expect((asked.at(-1) as Finished).outcome?.type).toBe("interrupt");
    const [interrupt] = await scratch.handle.db.select().from(runInterrupts).where(eq(runInterrupts.threadId, threadId));
    expect(interrupt).toMatchObject({ kind: "hand_off", status: "pending", handOffReason: expect.any(String) });
    const item = ApprovalInboxSchema.parse((await api(harness, member, "GET", "/api/approvals/inbox")).body).items.find((entry) => entry.threadId === threadId)!;
    expect(item).toMatchObject({ kind: "hand_off", toolName: "rename_thread" });

    expect((await api(harness, member, "POST", `/api/approvals/inbox/${item.interruptId}/answer`, { approved: true })).status).toBe(202);
    await harness.runs.drain();
    // Nothing ran: the title is unchanged and the call's effect ended denied.
    expect((await getThreadForUser(scratch.handle.db, { threadId, userId: member }))?.title).not.toBe("Kế hoạch");
    expect(await scratch.handle.db.select().from(externalEffects).where(eq(externalEffects.threadId, threadId))).toEqual([
      expect.objectContaining({ tool: "rename_thread", status: "denied" }),
    ]);
    const rows = (await auditOf(member, threadId)).map((row) => [row.eventType, row.decision, row.decisionSource, row.carriedOut]);
    expect(rows).toEqual(expect.arrayContaining([["action.decided", "hand_off", "rule", false]]));
    expect(rows.some(([, , , carriedOut]) => carriedOut === true)).toBe(false);
  });

  test("Audit: the person sees only their own trail; the administrator sees everyone's; CSV is formula-guarded and the export itself is recorded", async () => {
    const harness = await harnessWith([]);
    const base = { botId: await seededBotId(harness.app, other), threadId: null, runId: null, toolCallId: null, initiatorKind: "person" as const, eventType: "action.decided" as const, intent: "write" as const, target: {}, decidedEventId: null, errorName: null, ruleId: null };
    await insertAuditEvent(scratch.handle.db, { ...base, userId: other, action: "=HYPERLINK(\"x\")", decision: "deny", decisionSource: "rule", ruleLabel: "+1 rule", carriedOut: false });

    const mineOnly = AuditListSchema.parse((await api(harness, member, "GET", "/api/audit")).body);
    expect(mineOnly.events.every((row) => row.userId === member)).toBe(true);
    const everyone = AuditListSchema.parse((await api(harness, admin, "GET", `/api/admin/audit?userId=${other}`)).body);
    expect(everyone.events.map((row) => row.action)).toEqual(["=HYPERLINK(\"x\")"]);
    expect((await api(harness, admin, "GET", "/api/admin/audit?from=2026-02-01&to=2026-01-01")).status).toBe(400);

    const csv = await api(harness, admin, "GET", `/api/admin/audit/export?userId=${other}&view=blocked`);
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    // The header is sent only when the export was cut at AUDIT_EXPORT_MAX_ROWS.
    expect(csv.headers.get(AUDIT_EXPORT_TRUNCATED_HEADER)).toBeNull();
    const [header, line] = csv.text.split("\r\n");
    expect(header).toBe('"When","Person","Bot","Thread","Run","Event","Action","Intent","Started by","Decision","Decided by","Rule","Reason","Trial rule","Outcome"');
    // A cell a spreadsheet would read as a formula starts with an apostrophe.
    expect(line).toContain('"\'=HYPERLINK(""x"")"');
    expect(line).toContain('"\'+1 rule"');
    const exported = await scratch.handle.db.select().from(auditEvents).where(and(eq(auditEvents.userId, admin), eq(auditEvents.eventType, "audit.exported")));
    expect(exported.map((row) => row.target)).toEqual([{ view: "blocked", rowCount: "1", truncated: "false" }]);
    expect((await api(harness, member, "GET", "/api/admin/audit/export")).status).toBe(403);
  });

  test("Audit: a row an earlier version wrote with an intent this one no longer has is still listed, as written", async () => {
    const harness = await harnessWith([]);
    const botId = await seededBotId(harness.app, other);
    // audit_events.intent has no check constraint and the trail is append-only, so a value an earlier
    // version wrote stays as it was written.
    const inserted = (await scratch.handle.db.execute(sql`
      insert into audit_events (user_id, bot_id, initiator_kind, event_type, action, intent, decision, decision_source, carried_out, target)
      values (${other}, ${botId}, 'bot', 'action.decided', 'send_bot_message', 'coordination', 'allow', 'default', false, '{}'::jsonb)
      returning id`)) as unknown as Array<{ id: string }>;
    const id = inserted[0]!.id;

    const everyone = await api(harness, admin, "GET", `/api/admin/audit?userId=${other}`);
    expect(everyone.status).toBe(200);
    expect(AuditListSchema.parse(everyone.body).events.find((row) => row.id === id)).toMatchObject({ action: "send_bot_message", intent: "coordination" });
    const mine = await api(harness, other, "GET", "/api/audit");
    expect(mine.status).toBe(200);
    expect(AuditListSchema.parse(mine.body).events.map((row) => row.id)).toContain(id);
  });
});
