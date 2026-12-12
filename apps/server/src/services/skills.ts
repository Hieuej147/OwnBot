import { prepareSkillMarkdown, renameSkillMarkdown, type SetBotSkill, type SkillImportConfirmation, type SkillImportPreview, type WriteSkillRevision } from "@ownbot/contracts";
import { skillContentDigest, skillFileList, type prepareSkillPackage } from "../../../../packages/contracts/src/skills.node.ts";
import {
  createSkill, deleteSkill, getBotForUser, getSkill, getSkillRevision, listBotSkills, listSkillRevisions,
  listSkills, reviseSkill, writeBotSkill, builtinSkill, builtinSkills, getSkillBySlug, isBuiltinSlug, type Db, type DbTransaction,
} from "@ownbot/db";
import { createGithubSkillImporter } from "./skill-github.ts";

export class SkillError extends Error {
  constructor(
    readonly code: Exclude<Awaited<ReturnType<typeof reviseSkill>>, "saved" | "unchanged"> | "invalid_skill" | "skill_limit" | "skill_slug_taken",
    readonly reason?: string,
  ) {
    super(code);
    this.name = "SkillError";
  }
}

function requireSaved(status: Awaited<ReturnType<typeof reviseSkill>>) {
  if (status !== "saved" && status !== "unchanged") throw new SkillError(status);
}

function checkedRevision<T extends { content: string }>(slug: string, input: T) {
  const metadata = prepareSkillMarkdown(input.content, slug);
  if ("error" in metadata) throw new SkillError("invalid_skill", metadata.error);
  return { ...input, ...metadata };
}

export type SkillService = ReturnType<typeof createSkillService>;

type ImportPackage = ReturnType<typeof prepareSkillPackage> & { github?: SkillImportPreview["github"] };

export function createSkillService(db: Db, options = {
  githubEnabled: process.env.SKILLS_GITHUB_IMPORT === "1", githubToken: process.env.SKILLS_GITHUB_TOKEN, fetch: globalThis.fetch,
}) {
  const fromGithub = createGithubSkillImporter(options.fetch, options.githubToken);
  async function ownedSkill(userId: string, skillId: string) {
    if (skillId.startsWith("builtin:")) {
      const skill = builtinSkill(skillId);
      if (!skill) throw new SkillError("not_found");
      return skill;
    }
    const skill = await getSkill(db, { userId, skillId });
    if (!skill) throw new SkillError("not_found");
    return skill;
  }

  async function detail(userId: string, skillId: string) {
    if (skillId.startsWith("builtin:")) {
      const skill = builtinSkill(skillId);
      if (!skill) throw new SkillError("not_found");
      const { revision: _revision, revisions, ...summary } = skill;
      return { ...summary, revisions: revisions.map(({ files: _files, content: _content, ...metadata }) => metadata) };
    }
    return db.transaction(async (tx) => {
      const scope = { userId, skillId };
      const skill = await getSkill(tx, scope);
      if (!skill) throw new SkillError("not_found");
      return { ...skill, revisions: await listSkillRevisions(tx, scope) };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  async function bot(userId: string, botId: string) {
    if (!await getBotForUser(db, { userId, botId })) throw new SkillError("not_found");
  }

  async function preview(userId: string, pkg: ImportPackage, updateSkillId?: string): Promise<SkillImportPreview> {
    if (isBuiltinSlug(pkg.name)) throw new SkillError("skill_slug_taken");
    if (updateSkillId) {
      const skill = await ownedSkill(userId, updateSkillId);
      if (skill.slug !== pkg.name) throw new SkillError("invalid_skill", "The GitHub skill name changed. Import it as a new skill.");
    }
    const skill = await getSkillBySlug(db, userId, pkg.name);
    const revision = skill && await getSkillRevision(db, { userId, skillId: skill.id, revisionId: skill.latestRevisionId });
    return {
      kind: "preview", name: pkg.name, description: pkg.description, content: pkg.content, files: skillFileList(pkg.files),
      digest: skillContentDigest(pkg.content, pkg.files), github: pkg.github, warnings: pkg.warnings,
      previous: revision ? { number: revision.number, revisionId: revision.revisionId, content: revision.content, files: skillFileList(revision.files) } : null,
    };
  }

  async function saveImport(userId: string, pkg: ImportPackage, confirmation: SkillImportConfirmation, updateSkillId?: string) {
    const reviewed = await preview(userId, pkg, updateSkillId);
    if (reviewed.digest !== confirmation.digest || (reviewed.previous?.revisionId ?? null) !== confirmation.expectedRevisionId) {
      throw new SkillError("revision_conflict");
    }
    const input = { ...pkg, source: pkg.github ? "github" as const : "upload" as const };
    if (reviewed.previous) {
      const skill = await getSkillBySlug(db, userId, pkg.name);
      if (!skill) throw new SkillError("revision_conflict");
      const status = await reviseSkill(db, { userId, skillId: skill.id }, input, { expectedRevision: reviewed.previous.revisionId, skipUnchanged: !!updateSkillId });
      requireSaved(status);
      return { status, skill: await detail(userId, skill.id), warnings: pkg.warnings };
    }
    const result = await createSkill(db, { ...input, slug: pkg.name, userId });
    if (result.status !== "saved") throw new SkillError(result.status);
    return { status: "saved" as const, skill: await detail(userId, result.id), warnings: pkg.warnings };
  }

  async function install(userId: string, slug: string, input: { content: string; source: WriteSkillRevision["source"] | "bot" }, botId?: string, database: Db | DbTransaction = db) {
    const { warnings, ...revision } = checkedRevision(slug, input);
    const result = await createSkill(database, { userId, slug, ...revision, ...(botId ? { botId } : {}) });
    if (result.status !== "saved") throw new SkillError(result.status);
    return { id: result.id, warnings };
  }

  return {
    ownedSkill,
    bot,
    detail,
    async list(userId: string) {
      return { skills: [...await listSkills(db, userId), ...builtinSkills.map(({ revision: _revision, revisions: _revisions, ...skill }) => skill)], githubImportEnabled: options.githubEnabled };
    },
    async revision(userId: string, skillId: string, revisionId: string) {
      const revision = skillId.startsWith("builtin:") ? builtinSkill(skillId)?.revisions.find((row) => row.revisionId === revisionId) : await getSkillRevision(db, { userId, skillId, revisionId });
      if (!revision || revision.revisionId !== revisionId) throw new SkillError("not_found");
      return { ...revision, files: skillFileList(revision.files) };
    },
    async create(userId: string, { slug, ...input }: WriteSkillRevision & { slug: string }) {
      const { id, warnings } = await install(userId, slug, input);
      return { ...await detail(userId, id), warnings };
    },
    async installForBot(userId: string, botId: string, slug: string, content: string, tx: DbTransaction) {
      return (await install(userId, slug, { content, source: "bot" }, botId, tx)).id;
    },
    async revise(userId: string, skill: { id: string; slug: string }, input: WriteSkillRevision) {
      if (skill.id.startsWith("builtin:")) throw new SkillError("read_only");
      const { warnings, ...revision } = checkedRevision(skill.slug, input);
      requireSaved(await reviseSkill(db, { userId, skillId: skill.id }, revision));
      return { ...await detail(userId, skill.id), warnings };
    },
    async remove(userId: string, skillId: string) {
      if (skillId.startsWith("builtin:")) {
        await ownedSkill(userId, skillId);
        throw new SkillError("read_only");
      }
      if (!await deleteSkill(db, { userId, skillId })) throw new SkillError("not_found");
    },
    async copy(userId: string, skillId: string, slug: string) {
      const skill = builtinSkill(skillId);
      if (!skill) throw new SkillError("not_found");
      const renamed = renameSkillMarkdown(skill.revision.content, slug);
      if ("error" in renamed) throw new SkillError("invalid_skill", renamed.error);
      const result = await createSkill(db, {
        userId, slug, ...checkedRevision(slug, { content: renamed.content, source: "paste" }), files: skill.revision.files,
      });
      if (result.status !== "saved") throw new SkillError(result.status);
      return detail(userId, result.id);
    },
    preview,
    saveImport,
    async githubImport(userId: string, input: { url?: string; path?: string; commit?: string; updateSkillId?: string; confirmation?: SkillImportConfirmation }) {
      if (!options.githubEnabled) throw new SkillError("not_found");
      const source = input.updateSkillId ? (await ownedSkill(userId, input.updateSkillId)).github : undefined;
      const url = input.updateSkillId ? source?.url : input.url;
      if (!url) throw new SkillError("invalid_skill", "No GitHub source is available.");
      if (input.confirmation && (!input.commit || input.path === undefined)) throw new SkillError("invalid_skill", "Preview the GitHub skill first.");
      const pkg = await fromGithub({ url, path: source?.path ?? input.path, commit: input.commit }).catch((error: unknown) => {
        throw new SkillError("invalid_skill", error instanceof Error && error.name === "Error" ? error.message : "GitHub returned an invalid skill response.");
      });
      if (pkg.kind === "choices") return pkg;
      return input.confirmation ? saveImport(userId, pkg, input.confirmation, input.updateSkillId) : preview(userId, pkg, input.updateSkillId);
    },
    async listForBot(userId: string, botId: string) {
      await bot(userId, botId);
      return { skills: await listBotSkills(db, { userId, botId }) };
    },
    async set(userId: string, botId: string, skillId: string, input: SetBotSkill) {
      requireSaved(await writeBotSkill(db, { userId, botId, skillId }, input));
    },
    async pin(userId: string, botId: string, skillId: string, revisionId: string) {
      requireSaved(await writeBotSkill(db, { userId, botId, skillId }, { revisionId }));
    },
  };
}
