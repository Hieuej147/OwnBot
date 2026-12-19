import { and, asc, count, desc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { BOT_SKILLS_LIMIT, PROVIDER_RUN_ERROR_MESSAGES, SKILL_LIBRARY_LIMIT, redactCliOutput, type SkillFiles, type SkillGithubSource, type SkillSource } from "@ownbot/contracts";
import { skillContentDigest, validateSkillFiles, verifySkillPackage } from "../../../contracts/src/skills.node.ts";
import type { Db, DbTransaction } from "../client.ts";
import { botBuiltinSkills, botSkills, bots, skillRevisions, skills, users } from "../schema.ts";
import { builtinSkill, isBuiltinSlug } from "./builtin-skills.ts";

type SkillScope = { userId: string; skillId: string };
type BotScope = { userId: string; botId: string };
type BotWriteError = "not_found" | "bot_archived" | "bot_skill_limit";
type WriteResult = "saved" | BotWriteError;
type RevisionResult = WriteResult | "revision_conflict" | "unchanged" | "read_only";
type CreateResult = { status: "saved"; id: string } | { status: BotWriteError | "skill_limit" | "skill_slug_taken" };

const library = (userId: string) => eq(skills.userId, userId);
const skillScope = (scope: SkillScope) => and(library(scope.userId), eq(skills.id, scope.skillId));
const revisions = (scope: SkillScope) => and(eq(skillRevisions.userId, scope.userId), eq(skillRevisions.skillId, scope.skillId));
const bindings = (scope: BotScope) => and(eq(botSkills.userId, scope.userId), eq(botSkills.botId, scope.botId));
const builtinBindings = (scope: BotScope) => and(eq(botBuiltinSkills.userId, scope.userId), eq(botBuiltinSkills.botId, scope.botId));
const ownedBot = (scope: BotScope) => and(eq(bots.userId, scope.userId), eq(bots.id, scope.botId));
const latest = alias(skillRevisions, "latest_skill_revision");
const summaryFields = {
  id: skills.id, slug: skills.slug, name: skills.name, description: skills.description,
  latestRevisionId: latest.id, latestRevisionNumber: latest.number,
  createdAt: skills.createdAt, updatedAt: skills.updatedAt, github: latest.github,
};
const revisionFields = {
  revisionId: skillRevisions.id, number: skillRevisions.number, source: skillRevisions.source,
  contentDigest: skillRevisions.contentDigest, createdAt: skillRevisions.createdAt, github: skillRevisions.github,
};
const latestJoin = and(eq(latest.id, skills.latestRevisionId), eq(latest.userId, skills.userId), eq(latest.skillId, skills.id));
const pinnedJoin = and(eq(skillRevisions.id, botSkills.revisionId), eq(skillRevisions.userId, botSkills.userId), eq(skillRevisions.skillId, botSkills.skillId));

export function listSkills(db: Db, userId: string) {
  return db.select(summaryFields).from(skills).innerJoin(latest, latestJoin).where(library(userId)).orderBy(asc(skills.slug));
}

export async function getSkill(db: Db | DbTransaction, scope: SkillScope) {
  const [row] = await db.select(summaryFields).from(skills).innerJoin(latest, latestJoin).where(skillScope(scope));
  return row;
}

export async function getSkillBySlug(db: Db | DbTransaction, userId: string, slug: string) {
  const [row] = await db.select(summaryFields).from(skills).innerJoin(latest, latestJoin).where(and(library(userId), eq(skills.slug, slug)));
  return row;
}

export function listSkillRevisions(db: Db | DbTransaction, scope: SkillScope) {
  return db.select(revisionFields).from(skillRevisions).where(revisions(scope)).orderBy(desc(skillRevisions.number));
}

export async function findSkillRevisionByDigest(tx: DbTransaction, scope: SkillScope, digest: string) {
  const [row] = await tx.select({ revisionId: skillRevisions.id }).from(skillRevisions)
    .where(and(revisions(scope), eq(skillRevisions.contentDigest, digest))).orderBy(desc(skillRevisions.number)).limit(1);
  return row?.revisionId;
}

export async function getSkillRevision(db: Db | DbTransaction, scope: SkillScope & { revisionId: string }) {
  if (scope.revisionId.length !== 36) return undefined;
  const [row] = await db.select({ ...revisionFields, content: skillRevisions.content, files: skillRevisions.files }).from(skillRevisions)
    .where(and(revisions(scope), eq(skillRevisions.id, scope.revisionId)));
  return row;
}

type RevisionInput = { source: Exclude<SkillSource, "builtin">; content: string; name: string; description: string; files?: SkillFiles; github?: SkillGithubSource };

export async function lockSkillLibrary(tx: DbTransaction, userId: string): Promise<boolean> {
  const [owner] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
  return !!owner;
}

async function appendRevision(tx: DbTransaction, scope: SkillScope, input: RevisionInput, number: number) {
  const { source, content, name, description, files, github } = input;
  const invalid = validateSkillFiles(content, files);
  if (invalid) throw new Error(invalid);
  const [revision] = await tx.insert(skillRevisions).values({
    userId: scope.userId, skillId: scope.skillId, source, content, number, files, github, contentDigest: skillContentDigest(content, files),
  }).returning({ id: skillRevisions.id });
  await tx.update(skills).set({ name, description, latestRevisionId: revision!.id, updatedAt: sql`clock_timestamp()` }).where(skillScope(scope));
  return revision!.id;
}

export async function createSkill(db: Db | DbTransaction, input: RevisionInput & { slug: string; userId: string; botId?: string }): Promise<CreateResult> {
  if (isBuiltinSlug(input.slug)) return { status: "skill_slug_taken" };
  return db.transaction(async (tx) => {
    const bot = input.botId ? { userId: input.userId, botId: input.botId } : undefined;
    if (bot) {
      const denied = await lockBot(tx, bot);
      if (denied) return { status: denied };
      if (await botSkillLimitReached(tx, bot)) return { status: "bot_skill_limit" };
    }
    // Serialize creates for this owner so the limit holds under concurrent requests.
    if (!await lockSkillLibrary(tx, input.userId)) return { status: "not_found" };
    const [size] = await tx.select({ count: count() }).from(skills).where(library(input.userId));
    if (size!.count >= SKILL_LIBRARY_LIMIT) return { status: "skill_limit" };
    const { userId, slug, name, description } = input;
    const [row] = await tx.insert(skills).values({ userId, slug, name, description })
      .onConflictDoNothing({ target: [skills.userId, skills.slug] }).returning({ id: skills.id });
    if (!row) return { status: "skill_slug_taken" };
    const revisionId = await appendRevision(tx, { userId, skillId: row.id }, input, 1);
    if (bot) await upsertPin(tx, { ...bot, skillId: row.id }, revisionId, true);
    return { status: "saved", id: row.id };
  });
}

export async function reviseSkill(db: Db | DbTransaction, scope: SkillScope, input: RevisionInput, options: { expectedRevision?: string | number; botId?: string; skipUnchanged?: boolean; requireEnabledLocal?: boolean } = {}): Promise<RevisionResult> {
  if (scope.skillId.startsWith("builtin:")) return builtinSkill(scope.skillId) ? "read_only" : "not_found";
  return db.transaction(async (tx) => {
    const bot = options.botId ? { userId: scope.userId, botId: options.botId } : undefined;
    if (bot) {
      const denied = await lockBot(tx, bot);
      if (denied) return denied;
    }
    const [row] = await tx.select({ revisionId: skills.latestRevisionId }).from(skills).where(skillScope(scope)).for("update");
    if (!row?.revisionId) return "not_found";
    const previous = (await getSkillRevision(tx, { ...scope, revisionId: row.revisionId }))!;
    if (options.expectedRevision !== undefined && options.expectedRevision !== previous.revisionId && options.expectedRevision !== previous.number) return "revision_conflict";
    const [existing] = bot ? await tx.select({ enabled: botSkills.enabled, revisionId: botSkills.revisionId })
      .from(botSkills).where(and(bindings(bot), eq(botSkills.skillId, scope.skillId))) : [];
    if (options.requireEnabledLocal && (!existing?.enabled || existing.revisionId !== previous.revisionId
      || previous.source === "github" || previous.github || redactCliOutput(previous.content) !== previous.content)) return "read_only";
    const files = input.files ?? previous.files;
    if (options.skipUnchanged && skillContentDigest(input.content, files) === previous.contentDigest) return "unchanged";
    const revisionId = await appendRevision(tx, scope, { ...input, files }, previous.number + 1);
    if (bot) {
      await upsertPin(tx, { ...bot, skillId: scope.skillId }, revisionId, existing?.enabled ?? false);
    }
    return "saved";
  });
}

export async function deleteSkill(db: Db, scope: SkillScope): Promise<boolean> {
  const rows = await db.delete(skills).where(skillScope(scope)).returning({ id: skills.id });
  return rows.length > 0;
}

export async function listBotSkills(db: Db, scope: BotScope) {
  const rows = await db.select({
    skill: summaryFields, enabled: botSkills.enabled, revisionId: botSkills.revisionId, revisionNumber: skillRevisions.number,
  }).from(botSkills).innerJoin(skillRevisions, pinnedJoin)
    .innerJoin(skills, and(eq(skills.userId, botSkills.userId), eq(skills.id, botSkills.skillId)))
    .innerJoin(latest, latestJoin).where(bindings(scope)).orderBy(asc(skills.slug));
  const builtins = await db.select().from(botBuiltinSkills).where(builtinBindings(scope));
  return [...rows, ...builtins.flatMap(({ skillId, enabled, revisionId }) => {
    const skill = builtinSkill(skillId);
    if (!skill) return [];
    const { revision: _revision, revisions, ...summary } = skill;
    const revision = revisions.find((row) => row.revisionId === revisionId);
    if (!revision) return [];
    return [{ skill: summary, enabled, revisionId, revisionNumber: revision.number }];
  })];
}

async function lockBot(tx: DbTransaction, scope: BotScope): Promise<BotWriteError | undefined> {
  const [bot] = await tx.select({ archivedAt: bots.archivedAt }).from(bots).where(ownedBot(scope)).for("update");
  if (!bot) return "not_found";
  if (bot.archivedAt) return "bot_archived";
}

async function botSkillLimitReached(tx: DbTransaction, scope: BotScope) {
  const [user] = await tx.select({ count: count() }).from(botSkills).where(and(bindings(scope), eq(botSkills.enabled, true)));
  const [builtin] = await tx.select({ count: count() }).from(botBuiltinSkills).where(and(builtinBindings(scope), eq(botBuiltinSkills.enabled, true)));
  return user!.count + builtin!.count >= BOT_SKILLS_LIMIT;
}

async function upsertPin(tx: DbTransaction, { userId, botId, skillId }: BotScope & SkillScope, revisionId: string, enabled: boolean) {
  await tx.insert(botSkills).values({ userId, botId, skillId, revisionId, enabled })
    .onConflictDoUpdate({ target: [botSkills.userId, botSkills.botId, botSkills.skillId], set: { revisionId, enabled, updatedAt: sql`clock_timestamp()` } });
}

async function writeBuiltinPin(tx: DbTransaction, scope: BotScope & SkillScope, input: { enabled?: boolean; revisionId?: string }): Promise<WriteResult> {
  const skill = builtinSkill(scope.skillId);
  if (!skill || (input.revisionId && !skill.revisions.some((row) => row.revisionId === input.revisionId))) return "not_found";
  const [existing] = await tx.select().from(botBuiltinSkills).where(and(builtinBindings(scope), eq(botBuiltinSkills.skillId, scope.skillId)));
  if (input.enabled === undefined && !existing) return "not_found";
  const enabled = input.enabled ?? existing!.enabled;
  if (enabled && !existing?.enabled && await botSkillLimitReached(tx, scope)) return "bot_skill_limit";
  const revisionId = input.revisionId ?? existing?.revisionId ?? skill.latestRevisionId;
  await tx.insert(botBuiltinSkills).values({ ...scope, revisionId, enabled }).onConflictDoUpdate({
    target: [botBuiltinSkills.userId, botBuiltinSkills.botId, botBuiltinSkills.skillId], set: { revisionId, enabled },
  });
  return "saved";
}

export async function writeBotSkill(db: Db | DbTransaction, scope: BotScope & SkillScope, input: { enabled?: boolean; revisionId?: string }): Promise<WriteResult> {
  return db.transaction(async (tx) => {
    const denied = await lockBot(tx, scope);
    if (denied) return denied;
    if (scope.skillId.startsWith("builtin:")) return writeBuiltinPin(tx, scope, input);
    const [skill] = await tx.select({ latestRevisionId: skills.latestRevisionId }).from(skills).where(skillScope(scope)).for("key share");
    if (!skill?.latestRevisionId) return "not_found";
    if (input.revisionId && !await getSkillRevision(tx, { ...scope, revisionId: input.revisionId })) return "not_found";
    const where = and(bindings(scope), eq(botSkills.skillId, scope.skillId));
    const [existing] = await tx.select({ enabled: botSkills.enabled, revisionId: botSkills.revisionId }).from(botSkills).where(where);
    if (input.enabled === undefined && !existing) return "not_found";
    const enabled = input.enabled ?? existing!.enabled;
    if (enabled && !existing?.enabled && await botSkillLimitReached(tx, scope)) return "bot_skill_limit";
    const revisionId = input.revisionId ?? existing?.revisionId ?? skill.latestRevisionId;
    await upsertPin(tx, scope, revisionId, enabled);
    return "saved";
  });
}

export class InvalidSkillSnapshotError extends Error {
  constructor() {
    super(PROVIDER_RUN_ERROR_MESSAGES.pinnedSkillsInvalid);
    this.name = "InvalidSkillSnapshotError";
  }
}

/** Take one consistent snapshot of both kinds of pin for the entire run. */
export async function loadEnabledSkills(db: Db, scope: BotScope) {
  return db.transaction((tx) => readEnabledSkills(tx, scope), { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** Size the local pins before loading their contents for a bounded download. JSON escaping can add bytes. */
export async function enabledLocalSkillSize(tx: DbTransaction, scope: BotScope) {
  const [size] = await tx.select({
    count: count(),
    bytes: sql<number>`coalesce(sum(octet_length(${skillRevisions.content}) + (
      select coalesce(sum(greatest(0, octet_length(encoded) / 4 * 3 - 2)), 0)
      from jsonb_each_text(${skillRevisions.files}) as file(path, encoded)
    )), 0)`.mapWith(Number),
  }).from(botSkills).innerJoin(skillRevisions, pinnedJoin).where(and(bindings(scope), eq(botSkills.enabled, true)));
  return size!;
}

export async function readEnabledSkills(tx: DbTransaction, scope: BotScope) {
  const owned = await tx.select({
    skillId: skills.id, slug: skills.slug, revisionId: skillRevisions.id, number: skillRevisions.number,
    content: skillRevisions.content, contentDigest: skillRevisions.contentDigest, files: skillRevisions.files,
  }).from(botSkills).innerJoin(skillRevisions, pinnedJoin)
    .innerJoin(skills, and(eq(skills.id, botSkills.skillId), eq(skills.userId, botSkills.userId)))
    .where(and(bindings(scope), eq(botSkills.enabled, true)));
  const builtins = await tx.select().from(botBuiltinSkills).where(and(builtinBindings(scope), eq(botBuiltinSkills.enabled, true)));
  for (const { skillId, revisionId } of builtins) {
    const skill = builtinSkill(skillId);
    const revision = skill?.revisions.find((row) => row.revisionId === revisionId);
    if (!skill || !revision) throw new InvalidSkillSnapshotError();
    owned.push({ ...revision, skillId, slug: skill.slug });
  }
  const rows = owned.sort((a, b) => a.slug.localeCompare(b.slug));
  if (rows.length > BOT_SKILLS_LIMIT) throw new InvalidSkillSnapshotError();
  return rows.map((row) => {
    const metadata = verifySkillPackage(row);
    if (!metadata) {
      throw new InvalidSkillSnapshotError();
    }
    return { ...row, ...metadata };
  });
}

export type EnabledSkill = Awaited<ReturnType<typeof loadEnabledSkills>>[number];
