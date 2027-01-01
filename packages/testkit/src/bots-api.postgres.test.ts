import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import * as botDb from "@ownbot/db";
import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { BotsResponseSchema, PROVIDER_RETRY_EVENT, PROVIDER_RUN_ERROR_MESSAGES, formatSkillMarkdown, type AvatarConfig } from "@ownbot/contracts";
import { createSkill, deleteUsersByIds, getBotForUser, loadEnabledSkills, users } from "@ownbot/db";
import { BOT_INSTRUCTIONS_MAX_LENGTH, BOT_NAME_MAX_LENGTH } from "@ownbot/server";
import {
  type AgentHarness,
  createAgentHarness,
  postRun,
  runBody,
  seedActor,
  signInAs,
  asUser,
} from "@ownbot/testkit";

const enabled = process.env.VERIFY_DATABASE === "1";

interface BotJson {
  id: string;
  name: string;
  description: string;
  instructions: string;
  color: string;
  avatar: AvatarConfig | null;
  modelId: string | null;
  pinned: boolean;
  position: number;
  archivedAt: string | null;
}

describe.skipIf(!enabled)("bots API", () => {
  let harness: AgentHarness;
  const actors: string[] = [];

  beforeAll(() => {
    harness = createAgentHarness();
  });

  afterAll(async () => {
    if (!harness) return;
    await deleteUsersByIds(harness.db, actors);
    await harness.handle.close();
  });

  async function makeActor(): Promise<string> {
    const id = await seedActor(harness.db);
    actors.push(id);
    return id;
  }

  function api(
    userId: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    return Promise.resolve(
      harness.app.request(`/api/bots${path}`, {
        method,
        headers: { "content-type": "application/json", ...asUser(userId) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  }

  async function listBots(userId: string): Promise<BotJson[]> {
    const response = await api(userId, "GET", "");
    expect(response.status).toBe(200);
    return ((await response.json()) as { bots: BotJson[] }).bots;
  }

  async function createBot(userId: string, body: Record<string, unknown>): Promise<BotJson> {
    const response = await api(userId, "POST", "", body);
    expect(response.status).toBe(201);
    return ((await response.json()) as { bot: BotJson }).bot;
  }

  test("GET /api/bots lists the bots in roster order, without server-only fields", async () => {
    const userId = await makeActor();
    const created = await createBot(userId, { name: "Second" });

    const bots = await listBots(userId);
    expect(bots.map((bot) => bot.name)).toEqual(["Assistant", "Second"]);
    expect(bots[0]).toMatchObject({ archivedAt: null });
    expect(bots[1]).toMatchObject({ id: created.id });
    expect(bots[0]).not.toHaveProperty("userId");
    expect(bots[0]).not.toHaveProperty("isDefault");
  });

  test("GET /api/bots reports run activity and pending questions only in the caller's threads", async () => {
    const scratch = await createScratchDatabase();
    try {
      const db = scratch.handle.db;
      await migrate(db, { migrationsFolder });
      const { app } = createAgentHarness({ database: scratch.handle });
      const userId = await seedActor(db);
      await signInAs(db, userId, "owner");
      const member = await seedActor(db);
      const sender = await botDb.createBot(db, { userId, name: "Sender", provider: "claude" });
      const recipient = await botDb.createBot(db, { userId, name: "Recipient" });
      await db.insert(botDb.hostBotGrants).values({ userId: member, botId: sender.id });

      async function overview(actor: string, botId = sender.id) {
        const response = await app.request("/api/bots", { headers: asUser(actor) });
        expect(response.status).toBe(200);
        const bot = BotsResponseSchema.parse(await response.json()).bots.find(({ id }) => id === botId);
        if (!bot) throw new Error("Expected a visible bot");
        return bot;
      }

      const thread = await botDb.createThread(db, { userId, botId: sender.id });
      const run_ = await botDb.createRun(db, { threadId: thread.id, initiator: "routine" });
      const scope = { userId, threadId: thread.id, runId: run_.id };
      const idle = { running: null, lastFailure: null, chats: [] };
      const chat = (run: object | null, waiting = false) => ({ threadId: thread.id, runId: run_.id, run, waiting, failure: null, failedAt: null, completedAt: null });
      const routine = { queued: false, retry: false, hasParts: false, handoff: false, source: "routine" };
      expect((await overview(userId)).activity).toEqual({ running: null, lastFailure: null, chats: [chat({ ...routine, queued: true })] });
      const lease = await botDb.claimRunLease(db, { ...scope, owner: crypto.randomUUID(), durationMs: 60_000 });
      if (!lease || typeof lease !== "object") throw new Error("Expected a run lease");
      expect((await overview(userId)).activity).toEqual({ running: "routine", lastFailure: null, chats: [chat(routine)] });

      expect(await botDb.ensureLocalBotInbox(db, { userId, botId: recipient.id })).toBeDefined();
      const argsFingerprint = "a".repeat(64);
      const { effect } = await botDb.recordEffect(db, {
        ...scope, botId: sender.id, toolCallId: crypto.randomUUID(), tool: "send_message", intent: "write",
        argsFingerprint, decidedAuditId: crypto.randomUUID(), status: "executing",
      });
      const send = await db.transaction((tx) => botDb.queueBotDelivery(tx, {
        lease, effectId: effect.id, argsFingerprint, message: { recipientAgentIds: [recipient.id], text: "Check the report." },
      }));
      expect(send).toMatchObject({ ok: true });
      expect((await overview(userId)).activity).toEqual({ running: "handoff", lastFailure: null, chats: [chat({ ...routine, handoff: true })] });
      expect((await overview(userId, recipient.id)).activity).toMatchObject({ running: null, lastFailure: null });

      const anchorMessageId = crypto.randomUUID();
      await botDb.appendMessages(db, { ...scope, parentId: null, createdAt: new Date(), messages: [
        { id: anchorMessageId, role: "assistant", content: { text: "I need your input." } },
      ] });
      const soonest = new Date(Date.now() + 60_000);
      for (const [index, prompt] of [
        { confirmBlock: { type: "confirm" as const, title: "Publish?", actions: [{ id: "publish", label: "Publish" }] } },
        { question: [{ id: "topic", question: "Which topic?" }] },
      ].entries()) {
        await db.transaction((tx) => botDb.createCliQuestion(tx, {
          ...scope, ...prompt, botId: sender.id, anchorMessageId,
          toolCallId: crypto.randomUUID(), expiresAt: new Date(soonest.getTime() + index * 60_000),
        }));
      }
      expect((await overview(userId)).pendingApprovals).toBe(2);
      // Expiry writes nothing, so the overview names the next deadline for clients to refresh at.
      expect((await overview(userId)).pendingApprovalsExpireAt).toBe(soonest.toISOString());
      expect((await overview(userId)).activity.chats).toEqual([chat({ ...routine, handoff: true }, true)]);
      expect(await overview(member)).toMatchObject({ activity: idle, pendingApprovals: 0, pendingApprovalsExpireAt: null });

      await db.update(botDb.runs).set({ leaseUntil: sql`now() - interval '1 second'` }).where(and(
        eq(botDb.runs.id, scope.runId), eq(botDb.runs.threadId, scope.threadId),
        sql`exists (select 1 from ${botDb.threads} where ${botDb.threads.id} = ${botDb.runs.threadId}
          and ${botDb.threads.userId} = ${userId})`,
      ));
      expect((await overview(userId)).activity).toEqual({ running: null, lastFailure: null, chats: [chat(null, true)] });
    } finally {
      await scratch.drop();
    }
  });

  test("GET /api/bots reports the latest background failure until a newer run", async () => {
    const db = harness.db;
    const userId = await makeActor();
    const bot = await botDb.createBot(db, { userId, name: "Reporter" });
    const thread = await botDb.createThread(db, { userId, botId: bot.id });
    const run = await botDb.createRun(db, { threadId: thread.id, status: "running" });
    const scope = { userId, threadId: thread.id, runId: run.id };
    const activity = async () => {
      const response = await api(userId, "GET", "");
      return BotsResponseSchema.parse(await response.json()).bots.find(({ id }) => id === bot.id)?.activity;
    };

    const chat = { threadId: thread.id, runId: run.id, waiting: false, failedAt: null, completedAt: null };
    expect(await activity()).toEqual({ running: "working", lastFailure: null, chats: [
      { ...chat, run: { queued: false, retry: false, hasParts: false, handoff: false }, failure: null },
    ] });
    expect(await botDb.finishRun(db, {
      ...scope, from: ["running"], to: "failed", finishedAt: new Date(),
      events: [{ runId: run.id, type: "RUN_ERROR", payload: { message: PROVIDER_RUN_ERROR_MESSAGES.rateLimit, code: "provider" } }],
    })).toMatchObject({ ok: true });
    // The failure time lets a client drop the failure exactly a minute later, without polling.
    const [finished] = await db.select({ at: botDb.runs.finishedAt }).from(botDb.runs).where(eq(botDb.runs.id, run.id));
    expect(await activity()).toEqual({ running: null, lastFailure: "rate-limit", chats: [{ ...chat, run: null, failure: "rate-limit", failedAt: finished!.at!.toISOString() }] });
    const next = await botDb.createRun(db, { threadId: thread.id });
    expect(await activity()).toEqual({ running: null, lastFailure: null, chats: [
      { ...chat, runId: next.id, run: { queued: true, retry: false, hasParts: false, handoff: false }, failure: null },
    ] });
  });

  test("GET /api/bots reports each chat's run: retry, output, open handoff tools, completion, and a stop", async () => {
    const db = harness.db;
    const userId = await makeActor();
    const bot = await botDb.createBot(db, { userId, name: "Worker" });
    const busy = await botDb.createThread(db, { userId, botId: bot.id });
    const stopped = await botDb.createThread(db, { userId, botId: bot.id });
    const run = await botDb.createRun(db, { threadId: busy.id, status: "running" });
    const scope = { userId, threadId: busy.id, runId: run.id };
    const chats = async () => {
      const response = await api(userId, "GET", "");
      return BotsResponseSchema.parse(await response.json()).bots.find(({ id }) => id === bot.id)?.activity.chats ?? [];
    };
    const busyRun = async () => (await chats()).find(({ threadId }) => threadId === busy.id)?.run;
    const append = (events: { type: string; payload: Record<string, unknown> }[]) => db.transaction(async (tx) => {
      await botDb.lockThreadForWrite(tx, scope);
      await botDb.insertEvents(tx, { threadId: busy.id, events: events.map((event) => ({ runId: run.id, ...event })) });
    });
    const idleRun = { queued: false, retry: false, hasParts: false, handoff: false };

    expect(await busyRun()).toEqual(idleRun);
    await append([{ type: "CUSTOM", payload: { type: "CUSTOM", name: PROVIDER_RETRY_EVENT, value: { attempt: 1, maxAttempts: 3 } } }]);
    expect(await busyRun()).toEqual({ ...idleRun, retry: true });
    await append([{ type: "TOOL_CALL_START", payload: { type: "TOOL_CALL_START", toolCallId: "call-1", toolCallName: "task_create" } }]);
    expect(await busyRun()).toEqual({ ...idleRun, hasParts: true, handoff: true });
    await append([{ type: "TOOL_CALL_RESULT", payload: { type: "TOOL_CALL_RESULT", toolCallId: "call-1", messageId: "result-1", content: "{}" } }]);
    expect(await busyRun()).toEqual({ ...idleRun, hasParts: true });

    expect(await botDb.finishRun(db, {
      ...scope, from: ["running"], to: "completed", finishedAt: new Date(),
      events: [{ runId: run.id, type: "RUN_FINISHED", payload: { type: "RUN_FINISHED", threadId: busy.id, runId: run.id } }],
    })).toMatchObject({ ok: true });
    const cancelled = await botDb.createRun(db, { threadId: stopped.id, status: "running" });
    expect(await botDb.finishRun(db, {
      userId, threadId: stopped.id, runId: cancelled.id, from: ["running"], to: "cancelled", finishedAt: new Date(), events: [],
    })).toMatchObject({ ok: true });
    const [latest, done] = await chats();
    expect(latest).toEqual({ threadId: stopped.id, runId: cancelled.id, run: null, waiting: false, failure: null, failedAt: null, completedAt: null });
    expect(done).toMatchObject({ threadId: busy.id, runId: run.id, run: null, waiting: false, failure: null, failedAt: null, completedAt: expect.any(String) });
  });

  test("enables selected skills at creation and rolls back if a selected skill belongs to another actor", async () => {
    const owner = await makeActor();
    const outsider = await makeActor();
    const skill = await createSkill(harness.db, { userId: owner, slug: "scratch-notes", name: "scratch-notes",
      description: "Draft notes.", source: "paste", content: formatSkillMarkdown("scratch-notes", "Draft notes.", "Use bullets.") });
    if (skill.status !== "saved") throw new Error(skill.status);
    const skillIds = ["builtin:weekly-report", skill.id];
    const bot = await createBot(owner, { name: "Selected skills", skillIds, welcome: true });
    expect((await loadEnabledSkills(harness.db, { userId: owner, botId: bot.id })).map((item) => item.skillId)).toEqual([skill.id, "builtin:weekly-report"]);

    const response = await api(outsider, "POST", "", { name: "Foreign skill", skillIds, welcome: true });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
    expect((await listBots(outsider)).map(({ name }) => name)).not.toContain("Foreign skill");
  });

  test("GET /api/bots creates no bot for a user that has none: the person makes the first one", async () => {
    const userId = crypto.randomUUID();
    await harness.db.insert(users).values({ id: userId, email: `no-bot-${userId}@example.com` });
    actors.push(userId);
    await signInAs(harness.db, userId);

    expect(await listBots(userId)).toEqual([]);
    expect(await listBots(userId)).toEqual([]);
  });

  test("create, read and update preserve every response field and its order", async () => {
    const userId = await makeActor();
    const created = await api(userId, "POST", "", { name: "Wire", color: "#123456" });
    expect(created.status).toBe(201);
    const text = await created.text();
    const { bot } = JSON.parse(text) as { bot: BotJson & { createdAt: string; updatedAt: string } };
    const expected = {
      accessLevel: "manage", workspaceOwned: true, memberPrivate: false, memberEdited: false,
      id: bot.id, name: "Wire", description: "", instructions: "", color: "#123456",
      avatar: null, modelId: null, thinkingLevel: null, reasoningDisplay: "on", richUi: "auto", remoteFilesInPages: true, busyMessageMode: null, runtime: { kind: "cli", provider: null },
      pinned: false, position: 0, memoryLimit: 64, memoryReviewInterval: 20, archivedAt: null,
      createdAt: bot.createdAt, updatedAt: bot.updatedAt,
    };
    expect(text).toBe(JSON.stringify({ bot: expected }));
    const read = await api(userId, "GET", `/${bot.id}`);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe(text);
    const updated = await api(userId, "PATCH", `/${bot.id}`, { name: "Changed" });
    expect(updated.status).toBe(200);
    const updatedText = await updated.text();
    const changed = JSON.parse(updatedText) as { bot: { updatedAt: string } };
    expect(updatedText).toBe(JSON.stringify({ bot: { ...expected, name: "Changed", updatedAt: changed.bot.updatedAt } }));
  });

  test("a concurrent archive between the ownership check and update keeps 409", async () => {
    const userId = await makeActor();
    const bot = await createBot(userId, { name: "Race" });
    const race = vi.spyOn(botDb, "updateBot").mockResolvedValueOnce(undefined);
    try {
      const response = await api(userId, "PATCH", `/${bot.id}`, { name: "Changed" });
      expect(response.status).toBe(409);
      expect(await response.text()).toBe(JSON.stringify({ error: "bot_archived" }));
      expect(race).toHaveBeenCalledOnce();
    } finally {
      race.mockRestore();
    }
  });

  test("POST stores the fields and PATCH changes only what is sent", async () => {
    const userId = await makeActor();
    const bot = await createBot(userId, {
      name: "  Researcher  ",
      description: "Reads papers",
      instructions: "Cite sources.",
      color: "#ff8800",
      modelId: "vendor/model-x",
      pinned: true,
      position: 3,
    });
    expect(bot).toMatchObject({
      name: "Researcher",
      description: "Reads papers",
      instructions: "Cite sources.",
      color: "#ff8800",
      modelId: "vendor/model-x",
      pinned: true,
      position: 3,
    });

    const patched = await api(userId, "PATCH", `/${bot.id}`, { name: "Analyst", modelId: null });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { bot: BotJson }).bot).toMatchObject({
      id: bot.id,
      name: "Analyst",
      modelId: null,
      instructions: "Cite sources.",
      color: "#ff8800",
    });

    const read = await api(userId, "GET", `/${bot.id}`);
    expect(read.status).toBe(200);
    expect(((await read.json()) as { bot: BotJson }).bot.name).toBe("Analyst");
  });

  test("DELETE archives the bot: gone from the list, still readable, archiving twice is a no-op", async () => {
    const userId = await makeActor();
    const bot = await createBot(userId, { name: "Temporary" });

    expect((await api(userId, "DELETE", `/${bot.id}`)).status).toBe(204);
    expect((await listBots(userId)).map((row) => row.id)).not.toContain(bot.id);

    const read = await api(userId, "GET", `/${bot.id}`);
    expect(read.status).toBe(200);
    const archivedAt = ((await read.json()) as { bot: BotJson }).bot.archivedAt;
    expect(archivedAt).not.toBeNull();

    expect((await api(userId, "DELETE", `/${bot.id}`)).status).toBe(204);
    const row = await getBotForUser(harness.db, { botId: bot.id, userId });
    expect(row?.archivedAt?.toISOString()).toBe(archivedAt);
  });

  test("the old Assistant is a normal bot: archiving it leaves the user with no bot", async () => {
    const userId = await makeActor();
    const [assistant] = await listBots(userId);

    expect((await api(userId, "DELETE", `/${assistant!.id}`)).status).toBe(204);
    expect(await listBots(userId)).toEqual([]);
  });

  test("an archived bot cannot be edited (409)", async () => {
    const userId = await makeActor();
    const bot = await createBot(userId, { name: "Old" });
    await api(userId, "DELETE", `/${bot.id}`);

    const response = await api(userId, "PATCH", `/${bot.id}`, { name: "New" });
    expect(response.status).toBe(409);
    const row = await getBotForUser(harness.db, { botId: bot.id, userId });
    expect(row?.name).toBe("Old");
  });

  test("user B cannot list, read, patch, archive or run user A's bot (404 everywhere)", async () => {
    const userA = await makeActor();
    const userB = await makeActor();
    const botA = await createBot(userA, { name: "A private", instructions: "A secret prompt" });

    expect((await listBots(userB)).map((bot) => bot.id)).not.toContain(botA.id);

    const read = await api(userB, "GET", `/${botA.id}`);
    const patch = await api(userB, "PATCH", `/${botA.id}`, { name: "hijacked" });
    const archive = await api(userB, "DELETE", `/${botA.id}`);
    const run = await postRun(harness.app, {
      userId: userB,
      botId: botA.id,
      body: runBody({
        threadId: crypto.randomUUID(),
        messages: [{ id: crypto.randomUUID(), role: "user", content: "intrude" }],
      }),
    });

    for (const response of [read, patch, archive, run]) {
      expect(response.status).toBe(404);
      // Same body as for an id that does not exist at all: nothing reveals the bot.
      expect(await response.json()).toEqual({ error: "not_found" });
    }

    const row = await getBotForUser(harness.db, { botId: botA.id, userId: userA });
    expect(row).toMatchObject({ name: "A private", archivedAt: null });
  });

  test("an unknown or malformed bot id is 404 on every bot route", async () => {
    const userId = await makeActor();
    for (const id of [crypto.randomUUID(), "echo", "not-a-uuid"]) {
      expect((await api(userId, "GET", `/${id}`)).status).toBe(404);
      expect((await api(userId, "PATCH", `/${id}`, { name: "x" })).status).toBe(404);
      expect((await api(userId, "DELETE", `/${id}`)).status).toBe(404);
    }
  });

  test("name must be 1 to 100 characters (400 outside, accepted at the limit)", async () => {
    const userId = await makeActor();
    const atLimit = "n".repeat(BOT_NAME_MAX_LENGTH);

    expect((await createBot(userId, { name: atLimit })).name).toBe(atLimit);

    for (const name of ["", "   ", `${atLimit}n`, 42, null]) {
      const response = await api(userId, "POST", "", { name });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_body" });
    }
    expect((await api(userId, "POST", "", {})).status).toBe(400);

    const bot = await createBot(userId, { name: "Short" });
    expect((await api(userId, "PATCH", `/${bot.id}`, { name: `${atLimit}n` })).status).toBe(400);
    expect((await api(userId, "PATCH", `/${bot.id}`, { name: "" })).status).toBe(400);
  });

  test("instructions may be at most 20,000 characters (400 above, accepted at the limit)", async () => {
    const userId = await makeActor();
    const atLimit = "i".repeat(BOT_INSTRUCTIONS_MAX_LENGTH);

    const bot = await createBot(userId, { name: "Long prompt", instructions: atLimit });
    expect(bot.instructions).toHaveLength(BOT_INSTRUCTIONS_MAX_LENGTH);

    const tooLong = `${atLimit}i`;
    expect((await api(userId, "POST", "", { name: "x", instructions: tooLong })).status).toBe(400);
    expect((await api(userId, "PATCH", `/${bot.id}`, { instructions: tooLong })).status).toBe(400);

    const row = await getBotForUser(harness.db, { botId: bot.id, userId });
    expect(row?.instructions).toHaveLength(BOT_INSTRUCTIONS_MAX_LENGTH);
  });

  test("server-owned and unknown fields, empty patches and bad JSON are rejected (400)", async () => {
    const userId = await makeActor();
    const other = await makeActor();
    const bot = await createBot(userId, { name: "Mine" });

    for (const extra of [{ isDefault: true }, { userId: other }, { archivedAt: null }, { id: other }]) {
      expect((await api(userId, "POST", "", { name: "x", ...extra })).status).toBe(400);
      expect((await api(userId, "PATCH", `/${bot.id}`, extra)).status).toBe(400);
    }
    expect((await api(userId, "PATCH", `/${bot.id}`, {})).status).toBe(400);
    expect((await api(userId, "PATCH", `/${bot.id}`, { modelId: "" })).status).toBe(400);
    expect((await api(userId, "PATCH", `/${bot.id}`, { color: "red" })).status).toBe(400);

    const badJson = await harness.app.request("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: "{not json",
    });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toEqual({ error: "invalid_json" });

    const row = await getBotForUser(harness.db, { botId: bot.id, userId });
    expect(row).toMatchObject({ name: "Mine", userId });
  });

  describe("bot avatar settings and updates", () => {
    const seeded: AvatarConfig = { seed: "5f2c1a", shape: "clover", face: "ovals", accessory: "sprout" };
    const custom: AvatarConfig = { seed: null, shape: "hex", face: "wide", accessory: "cap" };

    async function getBot(userId: string, botId: string): Promise<BotJson> {
      const response = await api(userId, "GET", `/${botId}`);
      expect(response.status).toBe(200);
      return ((await response.json()) as { bot: BotJson }).bot;
    }

    async function patchBot(userId: string, botId: string, body: unknown): Promise<BotJson> {
      const response = await api(userId, "PATCH", `/${botId}`, body);
      expect(response.status).toBe(200);
      return ((await response.json()) as { bot: BotJson }).bot;
    }

    test("a bot created without an avatar has avatar null and the Graphite colour", async () => {
      const userId = await makeActor();
      const bot = await createBot(userId, { name: "Plain" });
      expect(bot).toMatchObject({ avatar: null, color: "#6b6b66" });
      expect(await getBot(userId, bot.id)).toMatchObject({ avatar: null, color: "#6b6b66" });

      const [assistant] = await listBots(userId);
      expect(assistant).toMatchObject({ name: "Assistant", avatar: null, color: "#6b6b66" });
    });

    test("POST stores the avatar; GET by id and the list return it", async () => {
      const userId = await makeActor();
      const bot = await createBot(userId, { name: "Seeded", avatar: seeded, color: "#e8604c" });
      expect(bot).toMatchObject({ avatar: seeded, color: "#e8604c" });
      expect((await getBot(userId, bot.id)).avatar).toEqual(seeded);

      const listed = (await listBots(userId)).find((row) => row.id === bot.id);
      expect(listed?.avatar).toEqual(seeded);
    });

    test("PATCH with only an avatar changes nothing else", async () => {
      const userId = await makeActor();
      const bot = await createBot(userId, { name: "Same", color: "#ff8800", instructions: "Keep." });

      const patched = await patchBot(userId, bot.id, { avatar: custom });
      expect(patched).toMatchObject({
        avatar: custom,
        name: "Same",
        color: "#ff8800",
        instructions: "Keep.",
      });
    });

    test("PATCH writes colour and avatar together (Shuffle)", async () => {
      const userId = await makeActor();
      const bot = await createBot(userId, { name: "Shuffled", avatar: custom });

      const patched = await patchBot(userId, bot.id, { color: "#e8604c", avatar: seeded });
      expect(patched).toMatchObject({ color: "#e8604c", avatar: seeded });
      const row = await getBotForUser(harness.db, { botId: bot.id, userId });
      expect(row).toMatchObject({ color: "#e8604c", avatar: seeded });

      // Both are validated before anything is written: a bad avatar leaves the colour alone.
      const rejected = await api(userId, "PATCH", `/${bot.id}`, {
        color: "#4c6fe0",
        avatar: { ...seeded, shape: "star" },
      });
      expect(rejected.status).toBe(400);
      expect(await getBot(userId, bot.id)).toMatchObject({ color: "#e8604c", avatar: seeded });
    });

    test("PATCH avatar null resets to the derived avatar; the colour stays", async () => {
      const userId = await makeActor();
      const bot = await createBot(userId, { name: "Reset", avatar: seeded, color: "#8b5cf6" });

      const patched = await patchBot(userId, bot.id, { avatar: null });
      expect(patched).toMatchObject({ avatar: null, color: "#8b5cf6" });
      expect((await getBot(userId, bot.id)).avatar).toBeNull();
    });

    test("an invalid avatar is 400 invalid_body on POST and PATCH and is not stored", async () => {
      const userId = await makeActor();
      const bot = await createBot(userId, { name: "Strict", avatar: seeded });

      const invalid: unknown[] = [
        { ...seeded, shape: "star" },
        { ...seeded, face: "angry" },
        { ...seeded, accessory: "hat" },
        { ...seeded, color: "#e8604c" },
        { ...seeded, seed: "5F2C1A" },
        { ...seeded, seed: "5f2c" },
        { ...seeded, seed: 123456 },
        { ...seeded, shape: null },
        { shape: "round", face: "dots", accessory: "none" },
        "5f2c1a",
        [],
      ];
      for (const avatar of invalid) {
        const created = await api(userId, "POST", "", { name: "x", avatar });
        expect(created.status).toBe(400);
        expect(await created.json()).toMatchObject({ error: "invalid_body" });

        const patched = await api(userId, "PATCH", `/${bot.id}`, { avatar });
        expect(patched.status).toBe(400);
        expect(await patched.json()).toMatchObject({ error: "invalid_body" });
      }
      expect((await getBot(userId, bot.id)).avatar).toEqual(seeded);
      expect((await listBots(userId)).map((row) => row.name)).toEqual(["Assistant", "Strict"]);
    });

    test("user B cannot read or change user A's avatar (404)", async () => {
      const userA = await makeActor();
      const userB = await makeActor();
      const botA = await createBot(userA, { name: "A", avatar: seeded });

      const read = await api(userB, "GET", `/${botA.id}`);
      const patch = await api(userB, "PATCH", `/${botA.id}`, { avatar: custom, color: "#000000" });
      const reset = await api(userB, "PATCH", `/${botA.id}`, { avatar: null });
      for (const response of [read, patch, reset]) {
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "not_found" });
      }
      expect((await listBots(userB)).map((bot) => bot.id)).not.toContain(botA.id);

      const row = await getBotForUser(harness.db, { botId: botA.id, userId: userA });
      expect(row).toMatchObject({ avatar: seeded, color: "#6b6b66" });
    });
  });
});
