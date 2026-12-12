import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { and, eq } from "drizzle-orm";
import { FakeSandboxProvider } from "@ownbot/adapters";
import { BOT_SKILLS_LIMIT, BotSkillListSchema, SKILL_LIBRARY_LIMIT, SkillDetailSchema, SkillImportPreviewSchema, SkillImportSaveSchema, SkillListSchema, SkillRevisionSchema, SkillWriteResultSchema, defaultPolicy } from "@ownbot/contracts";
import { botSkills, createBot, createRun, createThread, deleteUsersByIds, getSkillRevision, listSkillRevisions, loadEnabledSkills } from "@ownbot/db";
import { createActionGateway, createDbAuditStore } from "@ownbot/runner/gateway/gateway.ts";
import { createSandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { createToolRegistry, governedTools } from "@ownbot/runner/tools/governed.ts";
import { seedBot } from "@ownbot/db/test-seed";
import { asUser, createAgentHarness, seedActor, type AgentHarness } from "@ownbot/testkit";
import { skillContentDigest } from "../../contracts/src/skills.node.ts";

const markdown = (name: string, body = "Initial text.", description = "A test skill.") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
const licensed = (name: string, body: string) => markdown(name, body).replace("description:", "license: MIT\ndescription:");
const declaresTools = (content: string) => content.replace("license:", "allowed-tools: Bash Read\nlicense:");
const warnings = ["allowed-tools was removed: OwnBot Approvals decide tool access."];

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("owner skill library and bot pins", () => {
  let harness: AgentHarness;
  const actors: string[] = [];

  beforeAll(() => { harness = createAgentHarness(); });
  afterAll(async () => {
    if (!harness) return;
    await deleteUsersByIds(harness.db, actors);
    await harness.handle.close();
  });

  async function owner() {
    const userId = await seedActor(harness.db);
    actors.push(userId);
    const { id: botId } = await seedBot(harness.db, { userId });
    return { userId, botId };
  }

  const api = (userId: string, method: string, path: string, body?: unknown) => Promise.resolve(harness.app.request(path, {
    method, headers: { "content-type": "application/json", ...asUser(userId) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const create = (userId: string, slug: string) => api(userId, "POST", "/api/skills", { slug, source: "paste", content: markdown(slug) });
  const botPath = (botId: string, skillId?: string) => `/api/bots/${botId}/skills${skillId ? "/" + skillId : ""}`;
  const skillPath = (skillId: string) => `/api/skills/${skillId}`;
  async function expectMissing(response: Promise<Response>) {
    const result = await response;
    expect(result.status).toBe(404);
    expect(await result.json()).toEqual({ error: "not_found" });
  }
  async function createOk(userId: string, slug: string) {
    const response = await create(userId, slug);
    expect(response.status).toBe(201);
    return SkillDetailSchema.parse(await response.json());
  }

  test("conceals wrong skill, bot and revision ids across users and across skills", async () => {
    const a = await owner();
    const b = await owner();
    const skill = await createOk(a.userId, "isolated");
    const second = await createOk(a.userId, "second");
    const foreign = await createOk(b.userId, "isolated");
    expect(SkillListSchema.parse(await (await api(b.userId, "GET", "/api/skills")).json()).skills.filter((entry) => !entry.readOnly).map(({ id }) => id)).toEqual([foreign.id]);
    await expectMissing(api(b.userId, "GET", skillPath(skill.id)));
    await expectMissing(api(b.userId, "POST", skillPath(skill.id) + "/revisions", {}));
    await expectMissing(api(b.userId, "DELETE", skillPath(skill.id)));
    await expectMissing(api(b.userId, "GET", botPath(a.botId)));
    await expectMissing(api(b.userId, "PUT", botPath(b.botId, skill.id), { enabled: true }));
    await expectMissing(api(a.userId, "PUT", botPath(a.botId, skill.id), { enabled: true, revisionId: foreign.latestRevisionId }));
    await expectMissing(api(a.userId, "GET", `${skillPath(skill.id)}/revisions/${second.latestRevisionId}`));
    await expectMissing(api(a.userId, "PUT", botPath(a.botId, skill.id), { enabled: true, revisionId: "bad-id" }));
    await expectMissing(api(a.userId, "GET", skillPath("bad-id")));
    expect((await api(a.userId, "PUT", botPath(a.botId, skill.id), { enabled: true })).status).toBe(204);
    const otherBot = await createBot(harness.db, { userId: a.userId, name: "Other", instructions: "" });
    await expectMissing(api(a.userId, "PATCH", botPath(otherBot.id, skill.id) + "/revision", { revisionId: skill.latestRevisionId }));
    expect(await loadEnabledSkills(harness.db, { userId: a.userId, botId: otherBot.id })).toEqual([]);
  });

  test("appends immutable revisions, keeps old pins on disable and enable, and cascades deletion", async () => {
    const { userId, botId } = await owner();
    const skill = await createOk(userId, "revisioned");
    const path = skillPath(skill.id);
    const binding = botPath(botId, skill.id);
    expect((await api(userId, "PUT", binding, { enabled: true })).status).toBe(204);
    const next = await api(userId, "POST", path + "/revisions", {
      source: "upload", content: markdown(skill.slug, "New text.", "The second description."),
    });
    expect(next.status).toBe(201);
    const revised = SkillDetailSchema.parse(await next.json());
    expect(revised.revisions.map(({ number, source }) => [number, source])).toEqual([[2, "upload"], [1, "paste"]]);
    expect(revised.description).toBe("The second description.");
    const original = SkillRevisionSchema.parse(await (await api(userId, "GET", `${path}/revisions/${skill.latestRevisionId}`)).json());
    expect(original.content).toBe(markdown(skill.slug));
    expect(original.contentDigest).toBe(skill.revisions[0]!.contentDigest);
    expect(await loadEnabledSkills(harness.db, { userId, botId })).toEqual([expect.objectContaining({
      revisionId: original.revisionId, description: "A test skill.", content: original.content,
    })]);
    expect((await api(userId, "PUT", binding, { enabled: false })).status).toBe(204);
    expect(await loadEnabledSkills(harness.db, { userId, botId })).toEqual([]);
    expect((await api(userId, "PUT", binding, { enabled: true })).status).toBe(204);
    expect((await loadEnabledSkills(harness.db, { userId, botId }))[0]?.revisionId).toBe(original.revisionId);
    expect((await api(userId, "PATCH", binding + "/revision", { revisionId: revised.latestRevisionId })).status).toBe(204);
    expect((await loadEnabledSkills(harness.db, { userId, botId }))[0]?.revisionId).toBe(revised.latestRevisionId);
    expect((await api(userId, "DELETE", path)).status).toBe(204);
    expect(await listSkillRevisions(harness.db, { userId, skillId: skill.id })).toEqual([]);
    expect(await harness.db.select().from(botSkills).where(and(eq(botSkills.userId, userId), eq(botSkills.botId, botId), eq(botSkills.skillId, skill.id)))).toEqual([]);
    expect(BotSkillListSchema.parse(await (await api(userId, "GET", botPath(botId))).json()).skills).toEqual([]);
  });

  test("enforces owner and enabled-per-bot limits under concurrent writes", async () => {
    const { userId, botId } = await owner();
    const ids: string[] = [];
    for (let index = 0; index < SKILL_LIBRARY_LIMIT - 1; index++) {
      ids.push((await createOk(userId, `skill-${index}`)).id);
    }
    const atLimit = await Promise.all([create(userId, "limit-a"), create(userId, "limit-b")]);
    expect(atLimit.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(await atLimit.find((result) => result.status === 409)!.json()).toEqual({ error: "skill_limit" });
    const enable = (id: string, enabled = true) => api(userId, "PUT", botPath(botId, id), { enabled });
    for (const id of ids.slice(0, BOT_SKILLS_LIMIT - 1)) expect((await enable(id)).status).toBe(204);
    const candidates = ids.slice(BOT_SKILLS_LIMIT - 1, BOT_SKILLS_LIMIT + 1);
    const enables = await Promise.all(candidates.map((id) => enable(id)));
    expect(enables.map((result) => result.status).sort()).toEqual([204, 409]);
    const denied = enables.findIndex((result) => result.status === 409);
    expect(await enables[denied]!.json()).toEqual({ error: "bot_skill_limit" });
    expect((await enable(ids[0]!, false)).status).toBe(204);
    expect((await enable(candidates[denied]!)).status).toBe(204);
    expect(await loadEnabledSkills(harness.db, { userId, botId })).toHaveLength(BOT_SKILLS_LIMIT);
  });

  test("create and revise responses warn and revisions store the stripped Markdown and digest", async () => {
    const { userId } = await owner();
    const slug = "licensed-draft";
    const createContent = licensed(slug, "Initial draft.");
    const created = await api(userId, "POST", "/api/skills", { slug, source: "paste", content: declaresTools(createContent) });
    expect(created.status).toBe(201);
    const skill = SkillWriteResultSchema.parse(await created.json());
    expect(skill.warnings).toEqual(warnings);

    const revisedContent = licensed(slug, "Revised draft.");
    const revised = await api(userId, "POST", `${skillPath(skill.id)}/revisions`, { source: "paste", content: declaresTools(revisedContent) });
    expect(revised.status).toBe(201);
    const next = SkillWriteResultSchema.parse(await revised.json());
    expect(next.warnings).toEqual(warnings);
    for (const [revisionId, content] of [[skill.latestRevisionId, createContent], [next.latestRevisionId, revisedContent]] as const) {
      expect(await getSkillRevision(harness.db, { userId, skillId: skill.id, revisionId }))
        .toMatchObject({ content, contentDigest: skillContentDigest(content) });
    }
  });

  test("folder preview saves immutable supporting files and detects a stale preview", async () => {
    const scope = await owner();
    const { userId } = scope;
    const form = (body: string, bytes: number[]) => {
      const fields = new FormData();
      fields.append("drafts/SKILL.md", new Blob([declaresTools(licensed("drafts", body))]), "SKILL.md");
      fields.append("drafts/reference/data.bin", new Blob([new Uint8Array(bytes)]), "data.bin");
      return fields;
    };
    const importRequest = (operation: string, body: FormData) => harness.app.request(`/api/skills/import/${operation}`, { method: "POST", headers: asUser(userId), body });
    const preview = async (body: FormData) => SkillImportPreviewSchema.parse(await (await importRequest("preview", body)).json());
    const save = (body: FormData, proposed: Awaited<ReturnType<typeof preview>>) => importRequest(
      `save?digest=${proposed.digest}&expectedRevisionId=${proposed.previous?.revisionId ?? ""}`, body,
    );
    const first = form("Use the first dataset.", [0, 255]);
    const initial = await preview(first);
    expect(initial).toMatchObject({
      name: "drafts", previous: null, files: [{ path: "reference/data.bin", size: 2 }],
      content: licensed("drafts", "Use the first dataset."), warnings,
      digest: skillContentDigest(licensed("drafts", "Use the first dataset."), { "reference/data.bin": "AP8=" }),
    });
    const library = SkillListSchema.parse(await (await api(userId, "GET", "/api/skills")).json());
    expect(library.skills.some(({ slug }) => slug === "drafts")).toBe(false);
    const saved = SkillImportSaveSchema.parse(await (await save(first, initial)).json());
    const { skill } = saved;
    expect(saved.warnings).toEqual(warnings);
    expect((await api(userId, "PUT", botPath(scope.botId, skill.id), { enabled: true })).status).toBe(204);

    const second = form("Use the new dataset.", [9, 8, 7]);
    const updated = await preview(second);
    expect(updated.previous).toMatchObject({ revisionId: skill.latestRevisionId, number: 1, files: initial.files });
    const { skill: revised } = SkillImportSaveSchema.parse(await (await save(second, updated)).json());
    expect(revised.latestRevisionNumber).toBe(2);
    expect((await save(second, updated)).status).toBe(409);
    expect((await getSkillRevision(harness.db, { userId, skillId: skill.id, revisionId: skill.latestRevisionId }))?.files).toEqual({ "reference/data.bin": "AP8=" });
    expect((await getSkillRevision(harness.db, { userId, skillId: skill.id, revisionId: revised.latestRevisionId }))?.files).toEqual({ "reference/data.bin": "CQgH" });
    expect(await loadEnabledSkills(harness.db, scope)).toMatchObject([{ revisionId: skill.latestRevisionId, files: { "reference/data.bin": "AP8=" } }]);
  });

  test("built-ins are reserved and read-only, can be copied, and are pinned by digest", async () => {
    const scope = await owner();
    const slug = "weekly-report";
    const id = `builtin:${slug}`;
    const path = skillPath(id);
    const builtin = SkillDetailSchema.parse(await (await api(scope.userId, "GET", path)).json());
    expect(builtin).toMatchObject({ readOnly: true, revisions: [{ source: "builtin", contentDigest: builtin.latestRevisionId }] });
    expect((await api(scope.userId, "DELETE", path)).status).toBe(409);
    expect((await api(scope.userId, "POST", `${path}/revisions`, { source: "paste", content: markdown(slug) })).status).toBe(409);
    expect((await create(scope.userId, slug)).status).toBe(409);
    expect((await api(scope.userId, "PUT", botPath(scope.botId, id), { enabled: true })).status).toBe(204);
    expect(await loadEnabledSkills(harness.db, scope)).toMatchObject([{ skillId: id, revisionId: builtin.latestRevisionId }]);
    const copy = await api(scope.userId, "POST", `${path}/copy`, { slug: "my-weekly-report" });
    expect(copy.status).toBe(201);
    const duplicated = SkillDetailSchema.parse(await copy.json());
    expect(duplicated).toMatchObject({ slug: "my-weekly-report", description: builtin.description });
    expect(duplicated.readOnly).toBeFalsy();
  });

  test("copying a third-party skill keeps its reference files and notices", async () => {
    const scope = await owner();
    const origin = skillPath("builtin:pstack-poteto-mode");
    const skill = SkillDetailSchema.parse(await (await api(scope.userId, "GET", origin)).json());
    expect(skill.catalog).toEqual({ category: "coding", source: "pstack" });
    const response = await api(scope.userId, "POST", `${origin}/copy`, { slug: "my-engineering-workflow" });
    expect(response.status).toBe(201);
    const copy = SkillDetailSchema.parse(await response.json());
    const copyRevision = await api(scope.userId, "GET", `${skillPath(copy.id)}/revisions/${copy.latestRevisionId}`);
    const originalRevision = await api(scope.userId, "GET", `${origin}/revisions/${skill.latestRevisionId}`);
    const original = SkillRevisionSchema.parse(await originalRevision.json());
    const copied = SkillRevisionSchema.parse(await copyRevision.json());
    expect(copied.content).toContain("name: my-engineering-workflow");
    expect(copied.files).toEqual(original.files);
    expect(copied.files.map(({ path }) => path)).toEqual(expect.arrayContaining(["LICENSE", "NOTICE.md", "playbooks/feature.md"]));
    expect(copy.catalog).toBeUndefined();
  });

  test("governed writes scope skill IDs to the owner and update only the calling bot's pin", async () => {
    const caller = await owner();
    const outsider = await owner();
    const teammate = { userId: caller.userId, botId: (await createBot(harness.db, { userId: caller.userId, name: "Teammate", instructions: "" })).id };
    const foreign = await createOk(outsider.userId, "foreign-skill");
    const { db } = harness;
    const thread = await createThread(db, caller);
    const run = await createRun(db, { threadId: thread.id, status: "running" });
    const policy = defaultPolicy({ personalRules: [{ id: crypto.randomUUID(), label: "Allow fixture writes", botId: null, effect: "allow", match: { tools: ["create_skill", "update_skill"] } }] });
    const stored = new Map<string, string>();
    const { tools } = governedTools({
      db, scope: { ...caller, threadId: thread.id, runId: run.id, initiator: "person" },
      gateway: createActionGateway({ audit: createDbAuditStore(db), policies: { load: async () => policy }, mode: "always_allow" }),
      storedArguments: async (id) => stored.get(id)!,
    });
    const call = (name: string, input: object) => {
      const toolCallId = crypto.randomUUID();
      stored.set(toolCallId, JSON.stringify(input));
      return tools.find((tool) => tool.name === name)!.execute(input, { toolCallId });
    };
    await expect(call("update_skill", { skillId: foreign.id, expectedRevision: 1, body: "No access." })).rejects.toThrow("404 Skill not found.");
    await expect(call("create_skill", { name: "weekly-report", description: "Reserved", body: "No access." })).rejects.toThrow(/built-in/);
    await expect(call("update_skill", { skillId: "builtin:weekly-report", expectedRevision: 1, body: "No access." })).rejects.toThrow(/read-only/);
    const { skillId } = await call("create_skill", { name: "our-draft", description: "Draft a report.", body: "First draft.", files: { "details.txt": "original" } }) as { skillId: string };
    expect(await loadEnabledSkills(db, caller)).toMatchObject([{ skillId, number: 1 }]);
    expect((await api(caller.userId, "PUT", botPath(teammate.botId, skillId), { enabled: true })).status).toBe(204);
    await expect(call("update_skill", { skillId, expectedRevision: 1, body: "Second draft.", files: { "details.txt": "changed" } })).resolves.toMatchObject({ revision: 2 });
    await expect(call("update_skill", { skillId, expectedRevision: 1, body: "Stale edit." })).rejects.toThrow(/revision changed/);
    expect(await loadEnabledSkills(db, caller)).toMatchObject([{ skillId, number: 2, files: { "details.txt": "Y2hhbmdlZA==" } }]);
    expect(await loadEnabledSkills(db, teammate)).toMatchObject([{ skillId, number: 1, files: { "details.txt": "b3JpZ2luYWw=" } }]);
  });

  test("bot skill creation and update strip workspace tool declarations and return warnings", async () => {
    const caller = await owner();
    const { db } = harness;
    const { id: threadId } = await createThread(db, caller);
    const { id: runId } = await createRun(db, { threadId, status: "running" });
    const policy = defaultPolicy({ personalRules: [{
      id: crypto.randomUUID(), label: "Allow workspace skill writes", botId: null, effect: "allow",
      match: { tools: ["read_file", "create_skill", "update_skill"] },
    }] });
    const provider = new FakeSandboxProvider();
    const sandbox = createSandboxLifecycle({ db, provider, deployment: "skill-test", egressCeiling: new Set() });
    const writeDraft = (body: string) => provider.writeFile({
      id: "", botId: caller.botId, generation: 1, kind: "fake", providerRef: `fake-${caller.botId}`, fresh: true,
    }, { path: "SKILL.md", content: declaresTools(licensed("workspace-draft", body)), append: false });
    let args = "";
    const { tools } = governedTools({
      db, scope: { ...caller, threadId, runId, initiator: "person" },
      gateway: createActionGateway({ audit: createDbAuditStore(db), policies: { load: async () => policy }, mode: "always_allow" }),
      registry: createToolRegistry({ sandbox }),
      storedArguments: async () => args,
    });
    const call = (name: string, input: object) => {
      args = JSON.stringify(input);
      return tools.find((tool) => tool.name === name)!.execute(input, { toolCallId: crypto.randomUUID() });
    };
    await writeDraft("First draft.");
    const created = await call("create_skill", { sourcePath: "/workspace" }) as { skillId: string };
    expect(created).toMatchObject({ revision: 1, warnings });
    expect(await loadEnabledSkills(db, caller)).toMatchObject([{
      content: licensed("workspace-draft", "First draft."),
      contentDigest: skillContentDigest(licensed("workspace-draft", "First draft.")),
    }]);
    await writeDraft("Revised draft.");
    await expect(call("update_skill", { skillId: created.skillId, expectedRevision: 1, sourcePath: "/workspace" }))
      .resolves.toMatchObject({ revision: 2, warnings });
    expect(await loadEnabledSkills(db, caller)).toMatchObject([{
      content: licensed("workspace-draft", "Revised draft."),
      contentDigest: skillContentDigest(licensed("workspace-draft", "Revised draft.")),
    }]);
    await writeDraft("Run !\x60pwd\x60.");
    await expect(call("update_skill", { skillId: created.skillId, expectedRevision: 2, sourcePath: "/workspace" }))
      .rejects.toThrow("Shell interpolation is forbidden in skills.");
  });
});
