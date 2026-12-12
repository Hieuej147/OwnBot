import { expect, test } from "vitest";
import { AuditListSchema } from "@ownbot/contracts";
import { createBot, createThread, deleteUsersByIds, insertAuditEvent } from "@ownbot/db";
import { asUser, createAgentHarness, seededBotId, seedActor } from "./harness.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("personal audit is scoped, filtered, masked and paginated with no raw payload", async () => {
  const harness = createAgentHarness(); const actors: string[] = [];
  try {
    const a = await seedActor(harness.db); actors.push(a);
    const b = await seedActor(harness.db); actors.push(b);
    const bot = await seededBotId(harness.app, a);
    const otherBot = await createBot(harness.db, { userId: a, name: "Other" });
    const thread = await createThread(harness.db, { userId: a, botId: bot });
    const runId = crypto.randomUUID();
    const input = { userId: a, botId: bot, threadId: thread.id, runId, initiatorKind: "person" as const, eventType: "action.decided" as const, action: "read_file", intent: "read" as const,
      target: { host: "redacted.example" }, decision: "allow" as const, decisionSource: "allow" as const, carriedOut: true, ruleId: null, ruleLabel: "the deciding rule", toolCallId: null, decidedEventId: null, errorName: null };
    const allowed = await insertAuditEvent(harness.db, input);
    const asked = await insertAuditEvent(harness.db, { ...input, decision: "ask", carriedOut: false, decisionSource: "ask" });
    const denied = await insertAuditEvent(harness.db, { ...input, decision: "deny", carriedOut: false, decisionSource: "default" });
    const failed = await insertAuditEvent(harness.db, { ...input, eventType: "action.failed", errorName: "Error", decidedEventId: allowed.id });
    const other = await insertAuditEvent(harness.db, { ...input, botId: otherBot.id, threadId: null, runId: null, action: "get_current_time" });
    const request = (query = "", user = a) => harness.app.request(`/api/audit${query}`, { headers: asUser(user) });
    const allResponse = await request(); expect(allResponse.status).toBe(200);
    const raw = await allResponse.text();
    expect(raw).not.toContain("redacted.example");
    // GOV1 (as OpenBot): a row names the rule that decided it.
    expect(raw).toContain("the deciding rule");
    const all = AuditListSchema.parse(JSON.parse(raw));
    expect(all.events.map((row) => row.id)).toEqual([other.id, failed.id, denied.id, asked.id, allowed.id]);
    const first = AuditListSchema.parse(await (await request("?limit=2")).json());
    const second = AuditListSchema.parse(await (await request(`?limit=2&cursor=${first.nextCursor}`)).json());
    const third = AuditListSchema.parse(await (await request(`?limit=2&cursor=${second.nextCursor}`)).json());
    expect([...first.events, ...second.events, ...third.events].map((row) => row.id)).toEqual(all.events.map((row) => row.id));
    expect(third.nextCursor).toBeNull();
    for (const [outcome, id] of [["allowed", allowed.id], ["asked", asked.id], ["denied", denied.id], ["failed", failed.id]]) {
      const page = AuditListSchema.parse(await (await request(`?botId=${bot}&threadId=${thread.id}&runId=${runId}&tool=read_file&outcome=${outcome}`)).json());
      expect(page.events.map((row) => row.id)).toEqual([id]);
    }
    expect(AuditListSchema.parse(await (await request("", b)).json()).events).toEqual([]);
    for (const query of [`?botId=${bot}`, `?threadId=${thread.id}`]) {
      const response = await request(query, b); expect(response.status).toBe(404); expect(await response.json()).toEqual({ error: "not_found" });
    }
    for (const field of ["botId", "threadId", "runId", "cursor"]) {
      const response = await request(`?${field}=bad`); expect(response.status).toBe(404); expect(await response.json()).toEqual({ error: "not_found" });
    }
    expect(AuditListSchema.parse(await (await request(`?cursor=${first.nextCursor}`, b)).json()).events).toEqual([]);
    expect((await harness.app.request("/api/audit")).status).toBe(401);
    expect(AuditListSchema.parse(await (await request(`?runId=${runId}`, b)).json()).events).toEqual([]);
    expect((await request("?limit=100")).status).toBe(200);
    expect((await request("?limit=101")).status).toBe(400);
    expect((await request("?outcome=unknown")).status).toBe(400);
    expect((await request("?tool=a&tool=b")).status).toBe(400);
    expect((await request("?userId=other")).status).toBe(400);
  } finally { await deleteUsersByIds(harness.db, actors); await harness.close(); }
});
