import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  BOT_SKILLS_LIMIT, BOT_TEMPLATE_FORMAT, BOT_TEMPLATE_MAX_BYTES, BotResponseSchema, BotTemplateListSchema,
  BotTemplatePreviewResponseSchema, BotTemplateSchema, SKILL_LIBRARY_LIMIT, formatSkillMarkdown, type BotTemplate,
} from "@ownbot/contracts";
import {
  botBuiltinSkills, bots, builtinSkill, createBot, createDb, createSkill, deleteUsersByIds, jobOutbox, listSchedules, listSkills,
  loadEnabledSkills, reviseSkill, runs, skills, threads, writeBotSkill,
} from "@ownbot/db";
import { createApp } from "@ownbot/server";
import { asUser, seedActor } from "./harness.ts";

const base: BotTemplate = {
  format: BOT_TEMPLATE_FORMAT, version: 1, name: "Briefing", title: "Research editor", description: "Drafts briefings.",
  avatar: { seed: null, shape: "gem", face: "visor", accessory: "halo" }, color: "#3aa3c4",
  instructions: "Use primary sources.", skills: [], routines: [],
};
const builtin = { kind: "builtin" as const, id: "builtin:weekly-report" };
const embedded = (slug: string, body = "Use the evidence.") => ({
  kind: "embedded" as const, slug, markdown: formatSkillMarkdown(slug, "Draft a briefing.", body),
});

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("bot template API", () => {
  let handle: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createApp>;
  const actors: string[] = [];

  beforeAll(() => {
    handle = createDb();
    app = createApp({ db: handle.db, readyTemplateProviders: async () => ["claude", "codex"] });
  });
  afterAll(async () => {
    if (handle) await deleteUsersByIds(handle.db, actors);
    await handle?.close();
  });

  async function actor() {
    const id = await seedActor(handle.db);
    actors.push(id);
    return id;
  }

  const request = (userId: string, method: string, path: string, body?: string) => app.request(path, {
    method, headers: { ...asUser(userId), "content-type": "application/json" }, body,
  });
  const post = (userId: string, path: string, input: unknown) => request(userId, "POST", path, JSON.stringify(input));
  const install = (userId: string, body: unknown) => post(userId, "/api/bot-templates/install", body);
  async function create(userId: string, body: unknown) {
    const response = await install(userId, body);
    expect(response.status).toBe(201);
    return BotResponseSchema.parse(await response.json()).bot;
  }

  test("installs a catalog template with a built-in pin and queues its welcome turn", async () => {
    const userId = await actor();
    const catalog = BotTemplateListSchema.parse(await (await request(userId, "GET", "/api/bot-templates")).json());
    expect(catalog.templates).toHaveLength(31);
    expect(catalog.templates.find(({ id }) => id === "writing")?.preview).toMatchObject({
      name: "Writing Partner", title: "Writer and editor", runtime: { provider: "claude" }, skills: [{ name: "weekly-report" }],
    });
    const bot = await create(userId, { builtinId: "writing" });
    expect(bot).toMatchObject({ name: "Writing Partner", title: "Writer and editor", runtime: { kind: "cli", provider: "claude" } });
    expect(await loadEnabledSkills(handle.db, { userId, botId: bot.id })).toEqual([expect.objectContaining({ skillId: builtin.id, number: 1 })]);
    const welcomeRuns = await handle.db.select({ status: runs.status }).from(runs).innerJoin(threads, eq(threads.id, runs.threadId))
      .where(and(eq(threads.userId, userId), eq(threads.botId, bot.id)));
    expect(welcomeRuns).toEqual([{ status: "queued" }]);
    expect(await listSkills(handle.db, userId)).toEqual([]);
  });

  test("the selected template model is stored before queuing the welcome and incompatible template effort is dropped", async () => {
    const userId = await actor();
    const template = { ...base, runtime: { provider: "claude", modelId: "sonnet", thinkingLevel: "high" } };
    const modelOverride = { provider: "claude", modelId: "haiku" };
    const bot = await create(userId, { template, modelOverride });
    expect(bot).toMatchObject({ modelId: "haiku", thinkingLevel: null });
    const [welcome] = await handle.db.select({ intent: runs.executionIntent }).from(runs).innerJoin(threads, eq(threads.id, runs.threadId))
      .where(and(eq(threads.userId, userId), eq(threads.botId, bot.id)));
    expect(welcome?.intent).toMatchObject({ bot: { provider: "claude", modelId: "haiku", thinkingLevel: null } });

    const stale = await install(userId, { template, modelOverride: { provider: "codex", modelId: "gpt" } });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ problems: [{ kind: "invalid_runtime" }] });
  });

  test("an imported template can use a different ready provider for its welcome", async () => {
    const userId = await actor();
    const template = { ...base, runtime: { provider: "claude", modelId: "sonnet", thinkingLevel: "high" } };
    const runtimeOverride = { provider: "codex", modelId: "gpt" };
    const bot = await create(userId, { template, runtimeOverride });
    expect(bot).toMatchObject({ runtime: { kind: "cli", provider: "codex" }, modelId: "gpt", thinkingLevel: null });
    const [welcome] = await handle.db.select({ intent: runs.executionIntent }).from(runs).innerJoin(threads, eq(threads.id, runs.threadId))
      .where(and(eq(threads.userId, userId), eq(threads.botId, bot.id)));
    expect(welcome?.intent).toMatchObject({ bot: { provider: "codex", modelId: "gpt", thinkingLevel: null } });

    const unavailable = await install(userId, { template, runtimeOverride: { provider: "pi", modelId: null } });
    expect(unavailable.status).toBe(409);
    expect(await unavailable.json()).toMatchObject({ problems: [{ kind: "invalid_runtime" }] });
  });

  test.each([
    { id: "ownbot-setup-guide", name: "OwnBot Setup Guide", slug: "pstack-poteto-mode", routines: 2 },
    { id: "application-security-reviewer", name: "Application Safeguards Reviewer", slug: "repository-threat-model", routines: 0 },
    { id: "qa-tester", name: "Release Check Runner", slug: "acceptance-check", routines: 1 },
  ])("installs $id with content-addressed skill pins and disabled routines", async ({ id, name, slug, routines }) => {
    const userId = await actor();
    const bot = await create(userId, { builtinId: id });
    expect(bot.name).toBe(name);
    const skill = builtinSkill(`builtin:${slug}`)!;
    const installed = await loadEnabledSkills(handle.db, { userId, botId: bot.id });
    expect(installed.find((row) => row.skillId === skill.id)).toMatchObject({
      revisionId: skill.latestRevisionId, content: skill.revision.content, files: skill.revision.files,
    });
    expect(await listSkills(handle.db, userId)).toEqual([]);
    const schedules = await listSchedules(handle.db, userId, bot.id);
    expect(schedules).toHaveLength(routines);
    for (const { enabled, nextRunAt, timezone } of schedules) {
      expect({ enabled, nextRunAt, timezone }).toEqual({ enabled: false, nextRunAt: null, timezone: "UTC" });
    }
  });

  test("exports the enabled pinned revision and recreates the profile, skills, and disabled time routine", async () => {
    const userId = await actor();
    const skill = { ...embedded("briefing"), files: { "references/notes.txt": "Café\r\n" } };
    const weekly = { name: "Weekly briefing", prompt: "Draft this week's briefing.", triggers: [{ type: "cron" as const, cron: "0 10 * * 1", timezone: "UTC" }] };
    const template = { ...base, runtime: { provider: "codex", modelId: "test-model", thinkingLevel: "high" }, skills: [skill, builtin], routines: [weekly] };
    const bot = await create(userId, { template });
    expect(bot).toMatchObject({ runtime: { provider: "codex" }, modelId: "test-model", thinkingLevel: "high" });
    const [record] = await listSkills(handle.db, userId);
    const pinned = record!.latestRevisionId;
    expect(await reviseSkill(handle.db, { userId, skillId: record!.id }, {
      source: "paste", content: embedded(skill.slug, "Use different evidence.").markdown, name: skill.slug, description: "Draft a briefing.",
    })).toBe("saved");

    const other = await createSkill(handle.db, { userId, slug: "disabled", name: "disabled", description: "Draft a briefing.", source: "paste", content: embedded("disabled").markdown });
    if (other.status !== "saved") throw new Error(other.status);
    expect(await writeBotSkill(handle.db, { userId, botId: bot.id, skillId: other.id }, { enabled: false })).toBe("saved");
    const exported = await request(userId, "GET", `/api/bots/${bot.id}/template`);
    expect(exported.status).toBe(200);
    expect(exported.headers.get("Content-Disposition")).toContain("attachment");
    const json = await exported.text();
    expect(BotTemplateSchema.parse(JSON.parse(json))).toEqual(template);
    const preview = BotTemplatePreviewResponseSchema.parse(await (await request(userId, "POST", "/api/bot-templates/preview", json)).json());
    expect(preview).toMatchObject({ preview: { title: base.title, skills: [{ name: skill.slug }, { name: "weekly-report" }], routines: [{ name: weekly.name }] }, problems: [] });

    const restored = await create(userId, { template: JSON.parse(json) });
    expect(restored).toMatchObject({ name: base.name, title: base.title, description: base.description, avatar: base.avatar, instructions: base.instructions });
    expect(restored.id).not.toBe(bot.id);
    expect(await loadEnabledSkills(handle.db, { userId, botId: restored.id })).toEqual([
      expect.objectContaining({ revisionId: pinned, skillId: record!.id, number: 1 }), expect.objectContaining({ skillId: builtin.id }),
    ]);
    expect(await listSkills(handle.db, userId)).toHaveLength(2);
    const [routine] = await listSchedules(handle.db, userId, restored.id);
    expect(routine).toMatchObject({ ...weekly, enabled: false, nextRunAt: null, channelId: null, notificationBindingIds: [], webhookEnabled: false });
    expect(await handle.db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, `${userId}:routine.wakeup:${routine!.id}`)))).toEqual([]);
    const enabled = await post(userId, `/api/routines/${routine!.id}/enable`, {});
    expect(enabled.status).toBe(200);
    expect(await enabled.json()).toMatchObject({ schedule: { enabled: true, nextRunAt: expect.any(String) } });
  });

  test("a remote bot export omits instructions and retains the stored profile", async () => {
    const userId = await actor();
    const bot = await createBot(handle.db, { userId, name: "External editor", description: "Edits drafts.",
      title: "Editor", instructions: "Old standing instructions", runtimeKind: "agui_remote", runtimeEndpointUrl: "https://agent.example/run" });
    const exported = await request(userId, "GET", `/api/bots/${bot.id}/template`);
    expect(exported.status).toBe(200);
    const template = BotTemplateSchema.parse(await exported.json());
    expect(template).toMatchObject({ name: bot.name, title: bot.title, description: bot.description });
    expect(template).not.toHaveProperty("instructions");
    const [stored] = await handle.db.select().from(bots).where(and(eq(bots.userId, userId), eq(bots.id, bot.id)));
    expect(stored?.instructions).toBe("Old standing instructions");
  });

  test("scopes lookups to the owner and drops unavailable runtime settings on install", async () => {
    const alice = await actor();
    const bob = await actor();
    const template = { ...base, runtime: { provider: "opencode", modelId: "elsewhere", thinkingLevel: "high" }, skills: [embedded("shared")] };
    const aliceBot = await create(alice, { template });
    const bobBot = await create(bob, { template });
    expect(bobBot).toMatchObject({ runtime: { provider: "claude" }, modelId: null, thinkingLevel: null });
    const [aliceSkill] = await listSkills(handle.db, alice);
    const [bobSkill] = await listSkills(handle.db, bob);
    expect(bobSkill).toMatchObject({ slug: "shared" });
    expect(bobSkill!.id).not.toBe(aliceSkill!.id);
    const conflict = { ...template, skills: [embedded("shared", "Different evidence.")] };
    const renamedBot = await create(bob, { template: conflict });
    const again = await create(bob, { template: conflict });
    const [renamed] = await loadEnabledSkills(handle.db, { userId: bob, botId: renamedBot.id });
    expect(renamed).toMatchObject({ slug: "shared-2" });
    expect(await loadEnabledSkills(handle.db, { userId: bob, botId: again.id })).toEqual([renamed]);
    for (const id of [aliceBot.id, "invalid-id", crypto.randomUUID()]) {
      const response = await request(bob, "GET", `/api/bots/${id}/template`);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
  });

  test("reports invalid files and skill limits without leaving any partial data", async () => {
    const userId = await actor();
    const items = Array.from({ length: SKILL_LIBRARY_LIMIT - 1 }, (_, index) => {
      const slug = `filler-${index}`;
      return { userId, slug, name: slug, description: "Filler skill" };
    });
    await handle.db.insert(skills).values(items);
    const before = await handle.db.select({ id: bots.id }).from(bots).where(eq(bots.userId, userId));
    const limited = await install(userId, { template: { ...base, skills: [builtin, embedded("one"), embedded("two")] } });
    expect(limited.status).toBe(409);
    expect(await limited.json()).toMatchObject({ problems: [{ kind: "skill_limit" }] });
    expect(await handle.db.select().from(skills).where(and(eq(skills.userId, userId), eq(skills.slug, "one")))).toEqual([]);
    expect(await handle.db.select({ id: bots.id }).from(bots).where(eq(bots.userId, userId))).toEqual(before);
    expect(await handle.db.select().from(botBuiltinSkills).where(eq(botBuiltinSkills.userId, userId))).toEqual([]);
    expect(await handle.db.select().from(jobOutbox).where(eq(jobOutbox.userId, userId))).toEqual([]);

    const tooMany = Array.from({ length: BOT_SKILLS_LIMIT + 1 }, (_, index) => ({ kind: "builtin", id: `builtin:entry-${index}` }));
    const excessive = await install(userId, { template: { ...base, skills: tooMany } });
    expect(excessive.status).toBe(400);
    expect(await excessive.json()).toMatchObject({ problems: [{ kind: "bot_skill_limit" }] });
    const preview = "/api/bot-templates/preview";
    for (const [body, kind] of [
      ["{", "invalid_json"],
      [" ".repeat(BOT_TEMPLATE_MAX_BYTES + 1), "too_large"],
      [JSON.stringify({ ...base, skills: [{ kind: "builtin", id: "builtin:missing" }] }), "unknown_builtin_skill"],
      [JSON.stringify({ ...base, skills: [{ ...embedded("wrong"), markdown: embedded("different").markdown }] }), "invalid_skill"],
    ] as const) {
      expect(await (await request(userId, "POST", preview, body)).json()).toMatchObject({ preview: null, problems: [{ kind }] });
    }
  });

  test("reports size and non-text file problems when enabled pins cannot be exported", async () => {
    const userId = await actor();
    const bot = await create(userId, { template: base });
    for (const [slug, file, kind, path] of [
      ["large-file", Buffer.alloc(BOT_TEMPLATE_MAX_BYTES + 1, "a"), "too_large", "guide.txt"],
      ["binary-file", Buffer.from([255, 0, 255]), "non_text_skill_file", "image.png"],
    ] as const) {
      const skill = await createSkill(handle.db, { userId, botId: bot.id, slug, name: slug, description: "Draft a briefing.", source: "upload",
        content: embedded(slug).markdown, files: { [path]: file.toString("base64") } });
      if (skill.status !== "saved") throw new Error(skill.status);
      const response = await request(userId, "GET", `/api/bots/${bot.id}/template`);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ problems: [{ kind }] });
      expect(await writeBotSkill(handle.db, { userId, botId: bot.id, skillId: skill.id }, { enabled: false })).toBe("saved");
    }
  });
});
