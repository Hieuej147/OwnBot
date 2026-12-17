import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import * as policyDb from "@ownbot/db";
import { ApprovalInboxSchema, RUN_AGENT_TOOL } from "@ownbot/contracts";
import type { BaseEvent } from "@ag-ui/core";
import { and, eq } from "drizzle-orm";
import {
  DEFAULT_POLICY_RULES,
  type DatabaseHandle,
  createDb,
  deleteUsersByIds,
  getThreadForUser,
  insertPolicyRule,
  policyRules,
} from "@ownbot/db";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { askBeforeChanges, createAgentHarness, seededBotId, postRun, readSseEvents, runBody, seedActor, asUser } from "./harness.ts";
import { type ScriptedTurns, type ScriptedStep, scriptTurns } from "../fixtures/scripted-turns.ts";

/**
 * "Always allow": POST/GET/DELETE /api/bots/:botId/policy-rules
 * manages a bot's allow rules, one registry tool each, for the actor's own bots only; and the rule
 * takes effect on the next run (a bot's allow beats the default ask for all bots; a deny still wins).
 */

const enabled = process.env.VERIFY_DATABASE === "1";

type Finished = BaseEvent & { outcome?: { type: string } };
type RuleJson = { id: string; label: string; match: unknown; createdAt: string };

const RENAME: ScriptedStep = {
  response: {
    kind: "tool-calls",
    text: ["Tôi sẽ đổi tên."],
    calls: [{ id: "call_rename", name: "rename_thread", arguments: '{"title":"Kế hoạch 🚀"}' }],
  },
};
const answer = (text: string): ScriptedStep => ({ response: { kind: "stream", chunks: [text] } });

describe.skipIf(!enabled)("policy rules API (Always allow)", () => {
  let observer: DatabaseHandle;
  const actors: string[] = [];
  const emulators: ScriptedTurns[] = [];

  beforeAll(() => {
    observer = createDb();
  });

  afterAll(async () => {
    await deleteUsersByIds(observer.db, actors);
    for (const emulator of emulators) await emulator.stop();
    await observer?.close();
  });

  /** A harness on the model emulator, with `users` fresh actors holding the default policy. */
  async function setup(steps: ScriptedStep[] = [], users = 1) {
    const emulator = scriptTurns(steps);
    emulators.push(emulator);
    const harness = createAgentHarness({
      runtime: framesOf(emulator.runtime({ model: "emulator",
        timeoutMs: 5000, })),
    });
    onTestFinished(() => harness.close());
    const ids: string[] = [];
    for (let index = 0; index < users; index += 1) {
      const id = await seedActor(harness.db);
      actors.push(id);
      ids.push(id);
    }
    const bots = await Promise.all(ids.map((id) => seededBotId(harness.app, id)));
    return { emulator, harness, users: ids, bots };
  }

  type Setup = Awaited<ReturnType<typeof setup>>;

  function api(at: Setup, userId: string, method: string, path: string, body?: unknown) {
    return Promise.resolve(
      at.harness.app.request(`/api/bots${path}`, {
        method,
        headers: { "content-type": "application/json", ...asUser(userId) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  }

  async function listRules(at: Setup, userId: string, botId: string): Promise<RuleJson[]> {
    const response = await api(at, userId, "GET", `/${botId}/policy-rules`);
    expect(response.status).toBe(200);
    return ((await response.json()) as { rules: RuleJson[] }).rules;
  }

  /** The title of a thread nothing renamed: the server's, from its first message. */
  const UNRENAMED = "Đổi tên đi";

  /** Sends a message on a new thread; returns how the run ended and the thread's title. */
  async function renameRun(at: Setup, userId: string) {
    const threadId = crypto.randomUUID();
    const response = await postRun(at.harness.app, {
      userId,
      body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Đổi tên đi" }] }),
    });
    expect(response.status).toBe(200);
    const frames = await readSseEvents(response);
    const last = frames.at(-1) as Finished;
    const title = (await getThreadForUser(at.harness.db, { threadId, userId }))?.title;
    return { type: last.type, outcome: last.outcome?.type, title };
  }

  test("POST stores one allow rule for one registry tool on this bot; a repeat returns it; GET lists it", async () => {
    const at = await setup();
    const [userId] = at.users as [string];
    const [botId] = at.bots as [string];
    expect(await listRules(at, userId, botId)).toEqual([]);

    const created = await api(at, userId, "POST", `/${botId}/policy-rules`, { tool: "rename_thread" });
    expect(created.status).toBe(201);
    expect(created.headers.get("content-type")).toBe("application/json");
    const createdText = await created.text();
    const { rule } = JSON.parse(createdText) as { rule: RuleJson };
    expect(createdText).toBe(JSON.stringify({ rule: { id: rule.id, label: "always allow: rename_thread", match: { tools: ["rename_thread"] }, createdAt: rule.createdAt } }));
    expect(rule).toMatchObject({ label: "always allow: rename_thread", match: { tools: ["rename_thread"] } });

    const again = await api(at, userId, "POST", `/${botId}/policy-rules`, { tool: "rename_thread" });
    expect(again.status).toBe(200);
    expect(await again.text()).toBe(createdText);

    expect((await listRules(at, userId, botId)).map((listed) => listed.id)).toEqual([rule.id]);
    const [row] = await observer.db.select().from(policyRules).where(eq(policyRules.id, rule.id));
    expect(row).toMatchObject({ userId, botId, effect: "allow", match: { tools: ["rename_thread"] } });
  });

  test("POST saves only the recorded provider tool for the owning bot and hides other approvals", async () => {
    const at = await setup([], 2);
    const [userA, userB] = at.users as [string, string];
    const [botA, botB] = at.bots as [string, string];
    const db = at.harness.db;
    const providerTool = { provider: "opencode", providerTool: "webfetch" };
    const thread = await policyDb.createThread(db, { userId: userA, botId: botA });
    const run = await policyDb.createRun(db, { threadId: thread.id, status: "running" });
    const scope = { userId: userA, botId: botA, threadId: thread.id, runId: run.id, toolCallId: "named-provider-call" };
    const anchorMessageId = crypto.randomUUID();
    await db.insert(policyDb.messages).values({
      id: anchorMessageId, threadId: thread.id, role: "assistant",
      content: { toolCalls: [{ id: scope.toolCallId, type: "function", function: {
        name: RUN_AGENT_TOOL, arguments: JSON.stringify(providerTool),
      } }] },
    });
    const audit = await policyDb.insertAuditEvent(db, {
      ...scope, eventType: "action.decided", action: RUN_AGENT_TOOL, initiatorKind: "person", intent: "write",
      target: providerTool, decision: "ask", decisionSource: "default", carriedOut: false,
    });
    const interrupt = await db.transaction((tx) => policyDb.createCliApproval(tx, {
      ...scope, tool: RUN_AGENT_TOOL, intent: "write", anchorMessageId, decidedAuditId: audit.id,
      argsFingerprint: "a".repeat(64), expiresAt: new Date(Date.now() + 60_000),
    }));
    const body = { tool: RUN_AGENT_TOOL, interruptId: interrupt.id, providerTool };
    const path = (botId: string) => `/${botId}/policy-rules`;
    const inbox = await at.harness.app.request("/api/approvals/inbox", { headers: asUser(userA) });
    expect(inbox.status).toBe(200);
    expect(ApprovalInboxSchema.parse(await inbox.json()).items).toContainEqual(expect.objectContaining({
      interruptId: interrupt.id, toolName: RUN_AGENT_TOOL, ...providerTool,
    }));

    for (const response of [
      await api(at, userA, "POST", path("not-a-uuid"), body),
      await api(at, userB, "POST", path(botA), body),
      await api(at, userB, "POST", path(botB), body),
      await api(at, userA, "POST", path(botA), { ...body, interruptId: crypto.randomUUID() }),
      await api(at, userA, "POST", path(botA), { ...body, providerTool: { ...providerTool, provider: "claude" } }),
      await api(at, userA, "POST", path(botA), { ...body, providerTool: { ...providerTool, providerTool: "other" } }),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
    expect(await listRules(at, userA, botA)).toEqual([]);

    const response = await api(at, userA, "POST", path(botA), body);
    expect(response.status).toBe(201);
    const { rule } = await response.json() as { rule: RuleJson };
    expect(rule.match).toEqual({ tools: [RUN_AGENT_TOOL], providerTool });
    expect(await listRules(at, userA, botA)).toEqual([rule]);
    expect((await api(at, userB, "DELETE", `${path(botB)}/${rule.id}`)).status).toBe(404);
    expect((await api(at, userA, "DELETE", `${path(botA)}/${rule.id}`)).status).toBe(204);
    expect(await listRules(at, userA, botA)).toEqual([]);
  });

  test.each(["bot_archived", "bot_not_found"] as const)("a repository race verdict keeps its exact response: %s", async (status) => {
    const at = await setup();
    const [userId] = at.users as [string];
    const [botId] = at.bots as [string];
    const race = vi.spyOn(policyDb, "allowToolForBot").mockResolvedValueOnce({ status });
    try {
      const response = await api(at, userId, "POST", `/${botId}/policy-rules`, { tool: "get_current_time" });
      expect(response.status).toBe(status === "bot_archived" ? 409 : 404);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(await response.text()).toBe(JSON.stringify({ error: status === "bot_archived" ? "bot_archived" : "not_found" }));
      expect(race).toHaveBeenCalledOnce();
    } finally {
      race.mockRestore();
    }
  });

  test("concurrent POSTs for the same tool store a single rule", async () => {
    const at = await setup();
    const [userId] = at.users as [string];
    const [botId] = at.bots as [string];
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => api(at, userId, "POST", `/${botId}/policy-rules`, { tool: "get_current_time" })),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([200, 200, 200, 200, 200, 201]);
    const rows = await observer.db
      .select()
      .from(policyRules)
      .where(and(eq(policyRules.userId, userId), eq(policyRules.botId, botId)));
    expect(rows).toHaveLength(1);
  });

  test("POST refuses unknown tools and anything but {tool}", async () => {
    const at = await setup();
    const [userId] = at.users as [string];
    const [botId] = at.bots as [string];
    const post = (body: unknown) => api(at, userId, "POST", `/${botId}/policy-rules`, body);

    const unknown = await post({ tool: "web_fetch" });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({ error: "unknown_tool" });

    // Native web rules must be derived from an actual pending call.
    const everyHost = await post({ tool: "fetch_url" });
    expect(everyHost.status).toBe(400);
    expect(await everyHost.json()).toEqual({ error: "invalid_body" });
    expect(await listRules(at, userId, botId)).toEqual([]);

    for (const body of [
      {},
      { tool: "" },
      { tool: 7 },
      { tool: "x".repeat(129) },
      { tool: "rename_thread", effect: "deny" },
      { tool: "rename_thread", match: {} },
      { tool: "rename_thread", botId: null },
    ]) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe("invalid_body");
    }
    expect(await listRules(at, userId, botId)).toEqual([]);
  });

  test("another user's bot or rule is not found; a bad id too", async () => {
    const at = await setup([], 2);
    const [userA, userB] = at.users as [string, string];
    const [botA, botB] = at.bots as [string, string];
    const created = await api(at, userA, "POST", `/${botA}/policy-rules`, { tool: "rename_thread" });
    expect(created.headers.get("content-type")).toBe("application/json");
    const createdText = await created.text();
    const { rule } = JSON.parse(createdText) as { rule: RuleJson };
    expect(createdText).toBe(JSON.stringify({ rule: { id: rule.id, label: "always allow: rename_thread", match: { tools: ["rename_thread"] }, createdAt: rule.createdAt } }));

    // B reaches for A's bot.
    expect((await api(at, userB, "GET", `/${botA}/policy-rules`)).status).toBe(404);
    expect((await api(at, userB, "POST", `/${botA}/policy-rules`, { tool: "rename_thread" })).status).toBe(404);
    expect((await api(at, userB, "DELETE", `/${botA}/policy-rules/${rule.id}`)).status).toBe(404);
    // B names A's rule under B's own bot.
    expect((await api(at, userB, "DELETE", `/${botB}/policy-rules/${rule.id}`)).status).toBe(404);
    expect((await api(at, userA, "GET", `/not-a-uuid/policy-rules`)).status).toBe(404);
    expect((await api(at, userA, "DELETE", `/${botA}/policy-rules/not-a-uuid`)).status).toBe(404);

    expect((await listRules(at, userA, botA)).map((listed) => listed.id)).toEqual([rule.id]);
    expect(await listRules(at, userB, botB)).toEqual([]);
  });

  test("DELETE removes this bot's allow rules only, never a deny, an ask or a rule for all bots", async () => {
    const at = await setup();
    const [userId] = at.users as [string];
    const [botId] = at.bots as [string];
    const deny = await insertPolicyRule(observer.db, { userId, botId, effect: "deny", match: { tools: ["get_current_time"] } });
    const ask = await insertPolicyRule(observer.db, { userId, botId, effect: "ask", match: { tools: ["get_current_time"] } });
    const [shared] = await observer.db
      .select()
      .from(policyRules)
      .where(and(eq(policyRules.userId, userId), eq(policyRules.effect, "allow")));
    expect(shared?.botId).toBeNull();

    for (const id of [deny.id, ask.id, shared!.id]) {
      expect((await api(at, userId, "DELETE", `/${botId}/policy-rules/${id}`)).status).toBe(404);
    }
    // GET lists this bot's allow rules only.
    expect(await listRules(at, userId, botId)).toEqual([]);

    const created = await api(at, userId, "POST", `/${botId}/policy-rules`, { tool: "rename_thread" });
    expect(created.headers.get("content-type")).toBe("application/json");
    const createdText = await created.text();
    const { rule } = JSON.parse(createdText) as { rule: RuleJson };
    expect(createdText).toBe(JSON.stringify({ rule: { id: rule.id, label: "always allow: rename_thread", match: { tools: ["rename_thread"] }, createdAt: rule.createdAt } }));
    expect((await api(at, userId, "DELETE", `/${botId}/policy-rules/${rule.id}`)).status).toBe(204);
    expect((await api(at, userId, "DELETE", `/${botId}/policy-rules/${rule.id}`)).status).toBe(404);
    const remaining = await observer.db.select({ id: policyRules.id }).from(policyRules).where(eq(policyRules.userId, userId));
    expect(remaining.map((row) => row.id).sort()).toEqual(
      expect.arrayContaining([deny.id, ask.id, shared!.id]),
    );
    // The user's default rules, the deny and the ask.
    expect(remaining).toHaveLength(DEFAULT_POLICY_RULES.length + 2);
  });

  test("an archived bot takes no new rule; its rules stay listed and removable", async () => {
    const at = await setup();
    const [userId] = at.users as [string];
    const made = await api(at, userId, "POST", "", { name: "Archivist" });
    const botId = ((await made.json()) as { bot: { id: string } }).bot.id;
    const created = await api(at, userId, "POST", `/${botId}/policy-rules`, { tool: "rename_thread" });
    expect(created.headers.get("content-type")).toBe("application/json");
    const createdText = await created.text();
    const { rule } = JSON.parse(createdText) as { rule: RuleJson };
    expect(createdText).toBe(JSON.stringify({ rule: { id: rule.id, label: "always allow: rename_thread", match: { tools: ["rename_thread"] }, createdAt: rule.createdAt } }));
    expect((await api(at, userId, "DELETE", `/${botId}`)).status).toBe(204);

    const refused = await api(at, userId, "POST", `/${botId}/policy-rules`, { tool: "get_current_time" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "bot_archived" });
    expect((await listRules(at, userId, botId)).map((listed) => listed.id)).toEqual([rule.id]);
    expect((await api(at, userId, "DELETE", `/${botId}/policy-rules/${rule.id}`)).status).toBe(204);
  });

  test("end to end: after Always allow the next rename runs without asking; deleting the rule asks again", async () => {
    // Run 1 asks (Ask before making changes), run 2 renames then answers, run 3 asks again.
    const at = await setup([RENAME, RENAME, answer("Đã đổi tên."), RENAME]);
    const [userId] = at.users as [string];
    const [botId] = at.bots as [string];
    await askBeforeChanges(at.harness.db, userId);

    expect(await renameRun(at, userId)).toMatchObject({ type: "RUN_FINISHED", outcome: "interrupt", title: UNRENAMED });

    const created = await api(at, userId, "POST", `/${botId}/policy-rules`, { tool: "rename_thread" });
    expect(created.headers.get("content-type")).toBe("application/json");
    const createdText = await created.text();
    const { rule } = JSON.parse(createdText) as { rule: RuleJson };
    expect(createdText).toBe(JSON.stringify({ rule: { id: rule.id, label: "always allow: rename_thread", match: { tools: ["rename_thread"] }, createdAt: rule.createdAt } }));
    expect(await renameRun(at, userId)).toMatchObject({ type: "RUN_FINISHED", outcome: "success", title: "Kế hoạch 🚀" });

    expect((await api(at, userId, "DELETE", `/${botId}/policy-rules/${rule.id}`)).status).toBe(204);
    expect(await renameRun(at, userId)).toMatchObject({ type: "RUN_FINISHED", outcome: "interrupt", title: UNRENAMED });
    expect(at.emulator.requests).toHaveLength(4);
  });

  test("end to end: a deny still wins over Always allow", async () => {
    const at = await setup([RENAME, answer("Không đổi được.")]);
    const [userId] = at.users as [string];
    const [botId] = at.bots as [string];
    await insertPolicyRule(observer.db, { userId, botId: null, effect: "deny", match: { tools: ["rename_thread"] } });
    expect((await api(at, userId, "POST", `/${botId}/policy-rules`, { tool: "rename_thread" })).status).toBe(201);

    const run = await renameRun(at, userId);
    expect(run.outcome).not.toBe("interrupt");
    expect(run.title).toBe(UNRENAMED);
  });
});
