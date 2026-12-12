import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { deleteUsersByIds } from "@ownbot/db";
import { type AgentHarness, asUser, createAgentHarness, seededBotId, seedActor } from "./harness.ts";

/**
 * The per-bot routes enforce ownership for every authentication mode. List responses include
 * only the caller's rows. These tests cover the routes outside error-contract.postgres.test.ts.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

describe.skipIf(!enabled)("one user never reaches another's bot", () => {
  let harness: AgentHarness;
  let owner: string;
  let other: string;
  let ownerBot: string;

  beforeAll(async () => {
    harness = createAgentHarness({ sandboxEgress: { ceiling: new Set(), available: true } });
    owner = await seedActor(harness.db);
    other = await seedActor(harness.db);
    ownerBot = await seededBotId(harness.app, owner);
  });

  afterAll(async () => {
    if (!harness) return;
    await deleteUsersByIds(harness.db, [owner, other]);
    await harness.close();
  });

  const routes: Array<{ name: string; method: string; path: (botId: string) => string; body?: string }> = [
    { name: "GET /api/bots/:botId/mcp-servers", method: "GET", path: (botId) => `/api/bots/${botId}/mcp-servers` },
    { name: "GET /api/bots/:botId/sandbox/egress", method: "GET", path: (botId) => `/api/bots/${botId}/sandbox/egress` },
    { name: "PUT /api/bots/:botId/sandbox/egress", method: "PUT", path: (botId) => `/api/bots/${botId}/sandbox/egress`, body: JSON.stringify({ enabled: false, hosts: [] }) },
    { name: "GET /api/bots/:botId/integrations", method: "GET", path: (botId) => `/api/bots/${botId}/integrations` },
    { name: "GET /api/bots/:botId/messaging/integrations", method: "GET", path: (botId) => `/api/bots/${botId}/messaging/integrations` },
    { name: "GET /api/bots/:botId/notifications", method: "GET", path: (botId) => `/api/bots/${botId}/notifications` },
  ];

  test.each(routes)("$name: another user's bot is the same 404 as an unknown one", async (route) => {
    for (const botId of [ownerBot, crypto.randomUUID()]) {
      const response = await harness.app.request(route.path(botId), {
        method: route.method,
        headers: { ...asUser(other), "content-type": "application/json" },
        ...(route.body ? { body: route.body } : {}),
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
  });

  test("the bot list answers only the caller's bots", async () => {
    const bots = (await (await harness.app.request("/api/bots", { headers: asUser(other) })).json()) as { bots: Array<{ id: string }> };
    expect(bots.bots.map((bot) => bot.id)).not.toContain(ownerBot);
    const own = (await (await harness.app.request("/api/bots", { headers: asUser(owner) })).json()) as { bots: Array<{ id: string }> };
    expect(own.bots.map((bot) => bot.id)).toContain(ownerBot);
  });
});
