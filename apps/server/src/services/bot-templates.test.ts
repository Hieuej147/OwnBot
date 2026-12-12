import { expect, test } from "vitest";
import { BOT_SKILLS_LIMIT, BOT_TEMPLATE_FORMAT, BOT_TEMPLATE_MAX_BYTES, BotTemplateListSchema, BotTemplateSchema, formatSkillMarkdown } from "@ownbot/contracts";
import { builtinBotTemplates, builtinSkill } from "@ownbot/db";
import { skillContentDigest } from "../../../../packages/contracts/src/skills.node.ts";
import { exportTemplateFiles, prepareTemplateSkill, resolveTemplateSkill } from "./bot-template-skills.ts";
import { createBotTemplateService, parseBotTemplate } from "./bot-templates.ts";

const profile = {
  format: BOT_TEMPLATE_FORMAT, version: 1, name: "Researcher", title: "Research", description: "Reads evidence.",
  instructions: "Cite primary sources.", avatar: null, color: "#3aa3c4", skills: [], routines: [],
};
const embedded = (slug: string) => ({ kind: "embedded" as const, slug, markdown: formatSkillMarkdown(slug, "Read evidence.", "Use dates.\n") });

test("all shipped templates have distinct ids, valid profiles and existing built-in skills", () => {
  expect(builtinBotTemplates).toHaveLength(31);
  expect(new Set(builtinBotTemplates.map(({ id }) => id)).size).toBe(builtinBotTemplates.length);
  for (const { template } of builtinBotTemplates) {
    expect(BotTemplateSchema.parse(template)).toEqual(template);
    expect(JSON.stringify(template)).not.toMatch(/openbot/i);
    expect(template.skills.length).toBeGreaterThanOrEqual(1);
    expect(template.skills.every((skill) => skill.kind === "builtin" && builtinSkill(skill.id))).toBe(true);
  }
  expect(builtinBotTemplates.flatMap(({ template }) => template.routines)).toHaveLength(11);
});

test("the gallery lists categories, routine previews and catalog skill sources", async () => {
  const service = createBotTemplateService({ db: {} as Parameters<typeof createBotTemplateService>[0]["db"], readyProviders: async () => ["claude"] });
  const catalog = BotTemplateListSchema.parse(await service.list()).templates;
  const setup = catalog.find(({ id }) => id === "ownbot-setup-guide");
  expect(catalog).toHaveLength(31);
  expect(setup).toMatchObject({
    category: "operations",
    preview: {
      skills: expect.arrayContaining([{ kind: "builtin", name: "pstack-poteto-mode", catalogSource: "pstack", description: expect.any(String) }]),
      routines: [{ name: "Bot conversation review" }, { name: "Weekly routine effectiveness review" }],
    },
  });
});

test("schema rejects foreign versions, excess skills, duplicate ids, and unknown profile or routine fields", () => {
  const builtins = Array.from({ length: BOT_SKILLS_LIMIT + 1 }, (_, n) => ({ kind: "builtin", id: `builtin:skill-${n}` }));
  expect(BotTemplateSchema.safeParse({ ...profile, skills: builtins.slice(1) }).success).toBe(true);
  const cases = [
    [{ ...profile, version: 2 }, "unsupported_version"],
    [{ ...profile, credentials: { value: "secret" } }, "invalid_format"],
    [{ ...profile, runtime: { provider: "unknown" } }, "invalid_runtime"],
    [{ ...profile, skills: builtins }, "bot_skill_limit"],
    [{ ...profile, skills: Array.from({ length: 11 }, (_, n) => embedded(`skill-${n}`)) }, "embedded_skill_limit"],
    [{ ...profile, skills: [embedded("same"), embedded("same")] }, "duplicate_skill"],
    [{ ...profile, skills: [{ ...embedded("unsafe"), files: { "../escape.txt": "text" } }] }, "invalid_skill"],
    [{ ...profile, routines: [{ name: "Hook", prompt: "Run", triggers: [], webhookEnabled: true }] }, "invalid_routine"],
  ] as const;
  for (const [raw, kind] of cases) {
    expect(parseBotTemplate(raw).problems).toEqual(expect.arrayContaining([expect.objectContaining({ kind })]));
  }
});

test("template size is measured in UTF-8 JSON bytes", () => {
  const raw = { ...profile, skills: [{ ...embedded("study"), files: { "guide.txt": "é".repeat(BOT_TEMPLATE_MAX_BYTES / 2) } }] };
  expect(JSON.stringify(raw).length).toBeLessThan(BOT_TEMPLATE_MAX_BYTES);
  expect(parseBotTemplate(raw).problems).toEqual([expect.objectContaining({ kind: "too_large" })]);
});

test("exported text attachments round-trip without changing the embedded revision digest", () => {
  const original = embedded("release-notes");
  const files = { "notes/guide.txt": Buffer.from("\uFEFFRésumé\r\n").toString("base64") };
  const exported = { ...original, files: exportTemplateFiles(files) };
  const template = BotTemplateSchema.parse(JSON.parse(JSON.stringify({ ...profile, skills: [exported] })));
  const [skill] = template.skills;
  if (!skill || skill.kind !== "embedded") throw new Error("Expected an embedded skill.");
  const imported = prepareTemplateSkill(skill);
  if ("error" in imported) throw new Error(imported.error);
  expect(imported.files).toEqual(files);
  expect(skillContentDigest(imported.content, imported.files)).toBe(skillContentDigest(original.markdown, files));
  expect(exportTemplateFiles({ "image.png": "/wA=" })).toBeUndefined();
});

test("slug collisions reuse a matching digest and preserve distinct names from the original template", async () => {
  const skill = prepareTemplateSkill(embedded("evidence"));
  if ("error" in skill) throw new Error(skill.error);
  const pin = { skillId: "existing", revisionId: "old-revision" };
  await expect(resolveTemplateSkill(skill, new Set(), async (slug, digest) =>
    slug === "evidence" && digest === skillContentDigest(skill.content) ? pin : undefined)).resolves.toEqual({ slug: "evidence", pin });

  const reserved = new Set(["evidence-2"]);
  const result = await resolveTemplateSkill(skill, reserved, async (slug) => slug === "evidence" ? "occupied" : undefined);
  expect(result).toMatchObject({ slug: "evidence-3", create: { content: embedded("evidence-3").markdown } });
  await expect(resolveTemplateSkill(skill, reserved, async (slug, digest) => {
    if (slug === "evidence") return "occupied";
    if (slug === "evidence-3" && digest === skillContentDigest(embedded("evidence-3").markdown)) return pin;
  })).resolves.toEqual({ slug: "evidence-3", pin });
});
