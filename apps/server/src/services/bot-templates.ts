import {
  BOT_SKILLS_LIMIT, BOT_TEMPLATE_EMBEDDED_SKILL_LIMIT, BOT_TEMPLATE_FORMAT, BOT_TEMPLATE_MAX_BYTES, BOT_TEMPLATE_ROUTINE_LIMIT, BOT_TEMPLATE_VERSION,
  BotTemplateSchema, SKILL_LIBRARY_LIMIT, resolveAvatar, type BotTemplate, type BotTemplatePreview,
  type BotTemplateProblem, type InstallBotTemplate, type ProviderId, type ScheduleTrigger,
} from "@ownbot/contracts";
import {
  InvalidSkillSnapshotError, builtinBotTemplates, builtinSkill, createBot, createSchedule, createSkill, databaseNow, enabledLocalSkillSize,
  findSkillRevisionByDigest, getBotForUser, getSkillBySlug, inReadOnlyTransaction, isBuiltinSlug, listSchedules,
  lockSkillLibrary, publishBotChanges, queueBotWelcome, readEnabledSkills, writeBotSkill, type Db,
} from "@ownbot/db";
import { InvalidScheduleError, resolveScheduleTriggers } from "@ownbot/runner/services/schedule-timing.ts";
import { BotError, botResponse } from "./bots.ts";
import { welcomePrompt } from "./bot-welcome.ts";
import { exportTemplateFiles, prepareTemplateSkill, resolveTemplateSkill, type PreparedTemplateSkill } from "./bot-template-skills.ts";

const messages: Record<BotTemplateProblem["kind"], string> = {
  invalid_json: "The file must contain valid UTF-8 JSON.",
  invalid_format: "Choose an OwnBot bot template JSON file.",
  unsupported_version: "This version of the template format is unsupported.",
  too_large: "A template JSON file must be at most 1 MB.",
  invalid_profile: "The template contains invalid bot profile fields.",
  invalid_runtime: "The template contains invalid provider, model, or thinking settings.",
  bot_skill_limit: `A bot can have at most ${BOT_SKILLS_LIMIT} enabled skills.`,
  embedded_skill_limit: `A template can contain at most ${BOT_TEMPLATE_EMBEDDED_SKILL_LIMIT} embedded skills.`,
  invalid_skill: "The template contains an invalid skill.",
  duplicate_skill: "Each skill may appear only once in a template.",
  unknown_builtin_skill: "A referenced built-in skill is unavailable on this host.",
  non_text_skill_file: "An enabled skill contains a file that cannot be exported as UTF-8 text.",
  skill_limit: `Your library can hold at most ${SKILL_LIBRARY_LIMIT} skills. Free up space to install this template.`,
  invalid_routine: "The template contains an invalid routine schedule.",
  duplicate_routine: "Routine names must be unique within the template.",
  routine_limit: `A template can contain at most ${BOT_TEMPLATE_ROUTINE_LIMIT} routines.`,
};

export function templateProblem(kind: BotTemplateProblem["kind"], message = messages[kind]): BotTemplateProblem {
  return { kind, message };
}

export class BotTemplateError extends Error {
  constructor(readonly problems: BotTemplateProblem[], readonly status: 400 | 409 | 413 = 400) {
    super("bot_template_error");
    this.name = "BotTemplateError";
  }
}

export function parseBotTemplate(raw: unknown) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { problems: [templateProblem("invalid_format")] };
  const parsed = BotTemplateSchema.safeParse(raw);
  if (parsed.success) return { template: parsed.data };
  const kinds = new Set<BotTemplateProblem["kind"]>();
  for (const issue of parsed.error.issues) {
    const [field] = issue.path;
    if (issue.code === "custom" && issue.params?.kind) kinds.add(issue.params.kind as BotTemplateProblem["kind"]);
    else if (field === "format" || (issue.code === "unrecognized_keys" && field === undefined)) kinds.add("invalid_format");
    else if (field === "version") kinds.add("unsupported_version");
    else if (field === "runtime") kinds.add("invalid_runtime");
    else if (field === "skills") kinds.add(issue.path.length === 1 && issue.code === "too_big" ? "bot_skill_limit" : "invalid_skill");
    else if (field === "routines") kinds.add(issue.path.length === 1 && issue.code === "too_big" ? "routine_limit" : "invalid_routine");
    else kinds.add("invalid_profile");
  }
  return { problems: Array.from(kinds, (kind) => templateProblem(kind)) };
}

type PreparedSkill = (Pick<NonNullable<ReturnType<typeof builtinSkill>>, "id" | "name" | "description" | "catalog"> & { kind: "builtin" })
  | ({ kind: "embedded" } & PreparedTemplateSkill);

function prepareTemplate(template: BotTemplate, now: Date) {
  const problems: BotTemplateProblem[] = [];
  const skills = template.skills.flatMap<PreparedSkill>((skill) => {
    if (skill.kind === "builtin") {
      const entry = builtinSkill(skill.id);
      if (entry) return [{ kind: skill.kind, id: entry.id, name: entry.name, description: entry.description, catalog: entry.catalog }];
      problems.push(templateProblem("unknown_builtin_skill", `Built-in skill ${skill.id} is unavailable on this host.`));
      return [];
    }
    const prepared = prepareTemplateSkill(skill);
    if ("error" in prepared) {
      problems.push(templateProblem("invalid_skill", `${skill.slug}: ${prepared.error}`));
      return [];
    }
    return [{ kind: skill.kind, ...prepared }];
  });
  const routines = template.routines.flatMap((routine) => {
    try {
      return [{ ...routine, triggers: resolveScheduleTriggers(routine.triggers, now) }];
    } catch (error) {
      if (!(error instanceof InvalidScheduleError)) throw error;
      const reason = error.reason === "too_frequent" ? "the triggers run too frequently" : "the triggers or timezone are invalid, or the time has passed";
      problems.push(templateProblem("invalid_routine", `${routine.name}: ${reason}.`));
      return [];
    }
  });
  return problems.length ? { problems } : { skills, routines };
}

function runtimeFor(template: BotTemplate, ready: readonly ProviderId[]): BotTemplatePreview["runtime"] {
  if (template.runtime && ready.includes(template.runtime.provider)) return template.runtime;
  return ready[0] ? { provider: ready[0] } : null;
}

function previewOf(template: BotTemplate, prepared: PreparedSkill[], ready: readonly ProviderId[]): BotTemplatePreview {
  const { name, title, description, avatar, color, routines } = template;
  return {
    name, title, description, avatar, color, runtime: runtimeFor(template, ready), suggestedRuntime: template.runtime,
    skills: prepared.map((skill) => ({
      kind: skill.kind, name: skill.name, description: skill.description,
      ...(skill.kind === "builtin" ? { catalogSource: skill.catalog.source } : {}),
    })),
    routines: routines.map(({ name }) => ({ name })),
  };
}

export function createBotTemplateService({ db, readyProviders }: { db: Db; readyProviders: () => Promise<readonly ProviderId[]> }) {
  return {
    async list() {
      const ready = await readyProviders();
      return { templates: builtinBotTemplates.map(({ id, category, template }) => {
        const prepared = prepareTemplate(template, new Date());
        if (!prepared.skills) throw new Error("Invalid built-in bot template.");
        return { id, category, preview: previewOf(template, prepared.skills, ready) };
      }) };
    },
    async preview(raw: unknown) {
      const parsed = parseBotTemplate(raw);
      if (!parsed.template) return { preview: null, problems: parsed.problems };
      const prepared = prepareTemplate(parsed.template, await databaseNow(db));
      if (!prepared.skills) return { preview: null, problems: prepared.problems };
      return { preview: previewOf(parsed.template, prepared.skills, await readyProviders()), problems: [] };
    },
    async install(userId: string, input: InstallBotTemplate) {
      const builtin = "builtinId" in input ? builtinBotTemplates.find(({ id }) => id === input.builtinId) : undefined;
      if ("builtinId" in input && !builtin) throw new BotError("not_found");
      const raw = "builtinId" in input ? builtin?.template : input.template;
      const parsed = parseBotTemplate(raw);
      if (!parsed.template) throw new BotTemplateError(parsed.problems);
      const template = parsed.template;
      const ready = await readyProviders();
      let runtime = runtimeFor(template, ready);
      if (input.runtimeOverride && !ready.includes(input.runtimeOverride.provider)) {
        throw new BotTemplateError([templateProblem("invalid_runtime", "The selected provider is no longer ready. Choose another provider or reconnect it.")], 409);
      }
      if (input.modelOverride && runtime?.provider !== input.modelOverride.provider) {
        throw new BotTemplateError([templateProblem("invalid_runtime", "The template's provider changed. Preview the template again before choosing a model.")], 409);
      }
      const override = input.runtimeOverride ?? input.modelOverride;
      if (override && (runtime?.provider !== override.provider || (runtime.modelId ?? null) !== override.modelId)) {
        runtime = { ...override, thinkingLevel: null };
      }
      return db.transaction(async (tx) => {
        const prepared = prepareTemplate(template, await databaseNow(tx));
        if (!prepared.skills) throw new BotTemplateError(prepared.problems);
        if (!await lockSkillLibrary(tx, userId)) throw new BotError("not_found");
        const { name, title, description, instructions, avatar, color } = template;
        const bot = await createBot(tx, { userId, name, title, description, ...(instructions !== undefined ? { instructions } : {}), avatar, color,
          provider: runtime?.provider ?? null, modelId: runtime?.modelId ?? null, thinkingLevel: runtime?.thinkingLevel ?? null });
        const scope = { userId, botId: bot.id };
        const reserved = new Set(template.skills.flatMap((skill) => skill.kind === "embedded" ? [skill.slug] : []));
        for (const skill of prepared.skills) {
          if (skill.kind === "builtin") {
            if (await writeBotSkill(tx, { ...scope, skillId: skill.id }, { enabled: true }) !== "saved") {
              throw new BotTemplateError([templateProblem("bot_skill_limit")], 409);
            }
            continue;
          }
          const resolved = await resolveTemplateSkill(skill, reserved, async (slug, digest) => {
            if (isBuiltinSlug(slug)) return "occupied";
            const existing = await getSkillBySlug(tx, userId, slug);
            if (!existing) return undefined;
            const revisionId = await findSkillRevisionByDigest(tx, { userId, skillId: existing.id }, digest);
            return revisionId ? { skillId: existing.id, revisionId } : "occupied";
          });
          if ("error" in resolved) throw new BotTemplateError([templateProblem("invalid_skill", `${skill.slug}: ${resolved.error}`)]);
          reserved.add(resolved.slug);
          if (resolved.pin) {
            const status = await writeBotSkill(tx, { ...scope, skillId: resolved.pin.skillId }, { enabled: true, revisionId: resolved.pin.revisionId });
            if (status !== "saved") throw new BotTemplateError([templateProblem(status === "bot_skill_limit" ? status : "invalid_skill")], 409);
          } else {
            const { status } = await createSkill(tx, { ...scope, ...resolved.create, source: "upload" });
            if (status !== "saved") throw new BotTemplateError([templateProblem(status === "skill_limit" || status === "bot_skill_limit" ? status : "invalid_skill")], 409);
          }
        }
        await queueBotWelcome(tx, { ...scope, text: welcomePrompt(bot) });
        for (const routine of prepared.routines) {
          const first = routine.triggers.find((trigger) => trigger.type === "cron");
          const result = await createSchedule(tx, { ...scope, ...routine, cron: first?.cron ?? "0 0 * * *", timezone: first?.timezone ?? "UTC",
            nextRunAt: null, enabled: false, notify: false });
          if (typeof result === "string") throw new BotTemplateError([templateProblem(result === "limit" ? "routine_limit" : result === "duplicate_name" ? "duplicate_routine" : "invalid_routine")], 409);
        }
        await publishBotChanges(tx, [bot.id]);
        return { bot: botResponse(bot) };
      });
    },
    async export(userId: string, botId: string) {
      return inReadOnlyTransaction(db, async (tx) => {
        const scope = { userId, botId };
        const bot = await getBotForUser(tx, scope);
        if (!bot) throw new BotError("not_found");
        const size = await enabledLocalSkillSize(tx, scope);
        if (size.count > BOT_TEMPLATE_EMBEDDED_SKILL_LIMIT) throw new BotTemplateError([templateProblem("embedded_skill_limit")], 409);
        if (size.bytes > BOT_TEMPLATE_MAX_BYTES) throw new BotTemplateError([templateProblem("too_large")], 409);
        const enabled = await readEnabledSkills(tx, scope).catch((error: unknown) => {
          if (error instanceof InvalidSkillSnapshotError) throw new BotTemplateError([templateProblem("invalid_skill")], 409);
          throw error;
        });
        const skills = enabled.map(({ skillId, slug, content, files }): BotTemplate["skills"][number] => {
          if (skillId.startsWith("builtin:")) return { kind: "builtin", id: skillId };
          const text = exportTemplateFiles(files);
          if (!text) throw new BotTemplateError([templateProblem("non_text_skill_file", `Skill ${slug} contains a file that cannot be exported as UTF-8 text.`)], 409);
          return { kind: "embedded", slug, markdown: content, files: text };
        });
        const now = await databaseNow(tx);
        const routines = (await listSchedules(tx, userId, botId)).flatMap((row) => {
          if (row.channelId) return [];
          const triggers: ScheduleTrigger[] = row.triggers ?? [{ type: "cron", cron: row.cron, timezone: row.timezone }];
          const upcoming = triggers.filter((trigger) => trigger.type === "cron" || Date.parse(trigger.runAt) > now.getTime());
          return upcoming.length ? [{ name: row.name, prompt: row.prompt, triggers: upcoming }] : [];
        });
        const parsed = parseBotTemplate({
          format: BOT_TEMPLATE_FORMAT, version: BOT_TEMPLATE_VERSION, name: bot.name, title: bot.title, description: bot.description,
          ...(bot.runtimeKind === "cli" ? { instructions: bot.instructions } : {}), avatar: resolveAvatar(bot), color: bot.color, skills, routines,
          ...(bot.runtimeKind === "cli" && bot.provider ? { runtime: { provider: bot.provider, modelId: bot.modelId, thinkingLevel: bot.thinkingLevel } } : {}),
        });
        if (!parsed.template) throw new BotTemplateError(parsed.problems, 409);
        return parsed.template;
      });
    },
  };
}

export type BotTemplateService = ReturnType<typeof createBotTemplateService>;
