import { z } from "zod";
import { CatalogCategorySchema, CatalogSourceSchema } from "./builtin-catalog.ts";
import { CreateBotBodySchema } from "./bots.ts";
import { ProviderIdSchema } from "./providers.ts";
import { ScheduleTriggerSchema } from "./schedules.ts";
import { BOT_SKILLS_LIMIT, SKILL_MAX_BYTES, SKILL_FILE_MAX_BYTES, SKILL_PACKAGE_MAX_FILES, isSkillPath } from "./skills.ts";

export const BOT_TEMPLATE_MAX_BYTES = 1_000_000;
export const BOT_TEMPLATE_EMBEDDED_SKILL_LIMIT = 10;
export const BOT_TEMPLATE_ROUTINE_LIMIT = 50;
export const BOT_TEMPLATE_FORMAT = "ownbot.bot-template";
export const BOT_TEMPLATE_VERSION = 1;

const encoder = new TextEncoder();
const portableText = (value: string) => !/[\u0000\uD800-\uDFFF]/u.test(value);
const slug = z.string().min(1).max(64).regex(/^[a-z0-9-]+$/);
const builtinSkillId = z.string().regex(/^builtin:[a-z0-9-]{1,64}$/);
const bot = CreateBotBodySchema.shape;
const profile = z.object({
  name: bot.name.refine(portableText),
  title: bot.title.unwrap().refine(portableText),
  description: bot.description.unwrap().refine(portableText),
  avatar: bot.avatar.unwrap(),
  color: bot.color.unwrap(),
});
const runtime = z.object({
  provider: ProviderIdSchema,
  modelId: bot.modelId.refine((value) => value == null || portableText(value)),
  thinkingLevel: bot.thinkingLevel,
}).strict();

const skill = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("builtin"), id: builtinSkillId }).strict(),
  z.object({
    kind: z.literal("embedded"),
    slug,
    markdown: z.string().min(1).max(SKILL_MAX_BYTES),
    files: z.record(z.string().max(1024).refine(isSkillPath), z.string().max(SKILL_FILE_MAX_BYTES).refine(portableText))
      .refine((files) => Object.keys(files).length < SKILL_PACKAGE_MAX_FILES).optional(),
  }).strict(),
]);

const routine = z.object({
  name: z.string().trim().min(1).max(200).refine(portableText),
  prompt: z.string().trim().min(1).max(16_384).refine(portableText),
  triggers: z.array(ScheduleTriggerSchema).min(1).max(20),
}).strict();

export const BotTemplateSchema = profile.extend({
  format: z.literal(BOT_TEMPLATE_FORMAT),
  version: z.literal(BOT_TEMPLATE_VERSION),
  instructions: bot.instructions.unwrap().refine(portableText).optional(),
  runtime: runtime.optional(),
  skills: z.array(skill).max(BOT_SKILLS_LIMIT),
  routines: z.array(routine).max(BOT_TEMPLATE_ROUTINE_LIMIT).default([]),
}).strict().superRefine((template, ctx) => {
  if (template.skills.filter((skill) => skill.kind === "embedded").length > BOT_TEMPLATE_EMBEDDED_SKILL_LIMIT) {
    ctx.addIssue({ code: "custom", path: ["skills"], params: { kind: "embedded_skill_limit" } });
  }
  const skillKeys = new Set<string>();
  template.skills.forEach((skill, index) => {
    const key = skill.kind === "builtin" ? skill.id : skill.slug;
    if (skillKeys.has(key)) ctx.addIssue({ code: "custom", path: ["skills", index], params: { kind: "duplicate_skill" } });
    skillKeys.add(key);
  });
  const routineNames = new Set<string>();
  template.routines.forEach((routine, index) => {
    const name = routine.name.toLowerCase();
    if (routineNames.has(name)) ctx.addIssue({ code: "custom", path: ["routines", index], params: { kind: "duplicate_routine" } });
    routineNames.add(name);
  });
  if (encoder.encode(JSON.stringify(template)).byteLength > BOT_TEMPLATE_MAX_BYTES) {
    ctx.addIssue({ code: "custom", params: { kind: "too_large" } });
  }
});

export const BotTemplateProblemSchema = z.object({
  kind: z.enum([
    "invalid_json", "invalid_format", "unsupported_version", "too_large", "invalid_profile", "invalid_runtime",
    "bot_skill_limit", "embedded_skill_limit", "invalid_skill", "duplicate_skill", "unknown_builtin_skill",
    "non_text_skill_file", "skill_limit", "invalid_routine", "duplicate_routine", "routine_limit",
  ]),
  message: z.string(),
});

export const BotTemplatePreviewSchema = profile.extend({
  runtime: runtime.nullable(),
  suggestedRuntime: runtime.optional(),
  skills: z.array(z.object({ kind: z.enum(["builtin", "embedded"]), name: z.string(), description: z.string(), catalogSource: CatalogSourceSchema.optional() })),
  routines: z.array(z.object({ name: z.string() })),
});

export const BotTemplateListSchema = z.object({
  templates: z.array(z.object({ id: slug, category: CatalogCategorySchema, preview: BotTemplatePreviewSchema })),
});
export const BotTemplatePreviewResponseSchema = z.union([
  z.object({ preview: BotTemplatePreviewSchema, problems: z.tuple([]) }),
  z.object({ preview: z.null(), problems: z.array(BotTemplateProblemSchema).min(1) }),
]);
const runtimeOverride = z.object({
  provider: ProviderIdSchema,
  modelId: bot.modelId.unwrap().refine((value) => value === null || portableText(value)),
}).strict();
const overrides = { modelOverride: runtimeOverride.optional(), runtimeOverride: runtimeOverride.optional() };
export const InstallBotTemplateSchema = z.union([
  z.object({ builtinId: slug, ...overrides }).strict(),
  z.object({ template: z.unknown(), ...overrides }).strict().refine((body) => Object.hasOwn(body, "template")),
]).refine((body) => !(body.modelOverride && body.runtimeOverride));

export type BotTemplate = z.infer<typeof BotTemplateSchema>;
export type BotTemplatePreview = z.infer<typeof BotTemplatePreviewSchema>;
export type BotTemplateProblem = z.infer<typeof BotTemplateProblemSchema>;
export type InstallBotTemplate = z.infer<typeof InstallBotTemplateSchema>;
