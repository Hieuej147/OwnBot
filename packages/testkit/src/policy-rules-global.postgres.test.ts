import { expect, test } from "vitest";
import { AllowRulesResponseSchema } from "@ownbot/contracts";
import { deleteUsersByIds, insertPolicyRule } from "@ownbot/db";
import { asUser, createAgentHarness, seededBotId, seedActor } from "./harness.ts";
import { eq, inArray } from "drizzle-orm";
import { policyRules } from "@ownbot/db";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("policy list includes only the owner's locked global rules and never allows deleting them", async () => {
  const harness = createAgentHarness();
  const actors: string[] = [];
  try {
    const a = await seedActor(harness.db); actors.push(a);
    const b = await seedActor(harness.db); actors.push(b);
    const bot = await seededBotId(harness.app, a);
    const global = await insertPolicyRule(harness.db, { userId: a, effect: "ask", match: { tools: ["rename_thread"] }, label: "Global A" });
    const foreign = await insertPolicyRule(harness.db, { userId: b, effect: "allow", match: { tools: ["rename_thread"] }, label: "Global B" });
    const own = await insertPolicyRule(harness.db, { userId: a, botId: bot, effect: "allow", match: { tools: ["rename_thread"] } });
    const response = await harness.app.request(`/api/bots/${bot}/policy-rules`, { headers: asUser(a) });
    expect(response.status).toBe(200);
    const body = AllowRulesResponseSchema.parse(await response.json());
    expect(body.rules.map((rule) => rule.id)).toEqual([own.id]);
    expect(body.globalRules).toContainEqual(expect.objectContaining({ id: global.id, botId: null, effect: "ask", label: "Global A" }));
    expect(body.globalRules.map((rule) => rule.id)).not.toContain(foreign.id);
    expect((await harness.app.request(`/api/bots/${bot}/policy-rules/${global.id}`, { method: "DELETE", headers: asUser(a) })).status).toBe(404);
    expect((await harness.app.request(`/api/bots/${bot}/policy-rules`, { headers: asUser(b) })).status).toBe(404);
    expect((await harness.app.request(`/api/bots/${bot}/policy-rules/${own.id}`, { method: "DELETE", headers: asUser(a) })).status).toBe(204);
  } finally { await deleteUsersByIds(harness.db, actors); await harness.close(); }
});

test.skipIf(process.env.VERIFY_DATABASE !== "1")("two host permissions retain their exact ids and inherited or foreign rules survive forged deletes", async () => {
  const harness = createAgentHarness();
  const actors: string[] = [];
  try {
    const owner = await seedActor(harness.db); actors.push(owner);
    const foreign = await seedActor(harness.db); actors.push(foreign);
    const botId = await seededBotId(harness.app, owner);
    const foreignBot = await seededBotId(harness.app, foreign);
    const otherBotResponse = await harness.app.request("/api/bots", { method: "POST", headers: { ...asUser(owner), "content-type": "application/json" }, body: JSON.stringify({ name: "Other bot" }) });
    expect(otherBotResponse.status).toBe(201);
    const otherBot = (await otherBotResponse.json() as { bot: { id: string } }).bot.id;
    const first = await insertPolicyRule(harness.db, { userId: owner, botId, effect: "allow", match: { tools: ["fetch_url"], hosts: ["a.example"] } });
    const second = await insertPolicyRule(harness.db, { userId: owner, botId, effect: "allow", match: { tools: ["fetch_url"], hosts: ["b.example"], initiators: ["person"], intents: ["fetch"] } });
    const inherited = await insertPolicyRule(harness.db, { userId: owner, effect: "allow", match: { servers: ["docs"], composioToolkits: ["gmail"], initiators: ["routine"] } });
    const foreignRule = await insertPolicyRule(harness.db, { userId: foreign, botId: foreignBot, effect: "allow", match: { tools: ["fetch_url"], hosts: ["foreign.example"] }, label: "FOREIGN_SECRET" });
    const otherRule = await insertPolicyRule(harness.db, { userId: owner, botId: otherBot, effect: "allow", match: {} });
    const denyRule = await insertPolicyRule(harness.db, { userId: owner, botId, effect: "deny", match: {} });
    const api = (path = "", method = "GET", user = owner, bot = botId) => harness.app.request(`/api/bots/${bot}/policy-rules${path}`, { method, headers: asUser(user) });
    const listed = await api();
    const text = await listed.text();
    const body = AllowRulesResponseSchema.parse(JSON.parse(text));
    expect(body.rules).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.id, match: first.match }), expect.objectContaining({ id: second.id, match: second.match }),
    ]));
    expect(body.rules).toHaveLength(2);
    expect(body.globalRules).toContainEqual(expect.objectContaining({ id: inherited.id, botId: null, effect: "allow", match: inherited.match }));
    for (const hidden of [foreignRule.id, "FOREIGN_SECRET", "foreign.example", otherRule.id, denyRule.id]) expect(text).not.toContain(hidden);
    for (const id of [inherited.id, foreignRule.id, otherRule.id, denyRule.id, crypto.randomUUID(), "malformed"]) {
      const denied = await api(`/${id}`, "DELETE");
      expect(denied.status).toBe(404);
      expect(await denied.json()).toEqual({ error: "not_found" });
    }
    const foreignDelete = await api(`/${first.id}`, "DELETE", foreign);
    expect(foreignDelete.status).toBe(404);
    expect(await foreignDelete.json()).toEqual({ error: "not_found" });
    expect((await api(`/${second.id}`, "DELETE")).status).toBe(204);
    expect(AllowRulesResponseSchema.parse(await (await api()).json()).rules.map((rule) => rule.id)).toEqual([first.id]);
    expect(await harness.db.select({ id: policyRules.id }).from(policyRules).where(inArray(policyRules.id, [first.id, inherited.id, foreignRule.id, otherRule.id, denyRule.id]))).toHaveLength(5);
    expect(await harness.db.select().from(policyRules).where(eq(policyRules.id, second.id))).toHaveLength(0);
  } finally { await deleteUsersByIds(harness.db, actors); await harness.close(); }
});
