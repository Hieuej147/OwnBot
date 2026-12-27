import { lockActorAccess } from "./actor-access.ts";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  DEFAULT_SKILL_LEARNING_MODE, LearnedSkillDraftSchema, redactCliOutput,
  type LearnedSkillDraft, type SkillLearningMode, type SkillQuestion,
} from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { bots, skillLearningSettings, skillQuestions, threads } from "../schema.ts";
import { getHostOwnerId, getUserRole } from "./auth.ts";
import { botAccessCondition, getAccessibleBot } from "./host-access.ts";
import { isBuiltinSlug } from "./builtin-skills.ts";
import { createSkill, getSkillBySlug, listBotSkills, reviseSkill } from "./skills.ts";
import { publishThreadChanges, publishThreadChangesWhere } from "./thread-changes.ts";

type Database = Db | DbTransaction;
type ThreadScope = { userId: string; threadId: string };
type BotScope = { userId: string; botId: string };
type QuestionScope = ThreadScope & { id: string };
export type SkillQuestionRow = typeof skillQuestions.$inferSelect;
export type SkillReviewTarget = { skillId: string; revisionId: string };

const QUESTION_LIMIT = 40;
const THREAD_QUESTION_LIMIT = 10;
const questionOrder = [desc(skillQuestions.createdAt), desc(skillQuestions.id)] as const;
const byThread = ({ userId, threadId }: ThreadScope) => and(eq(skillQuestions.userId, userId), eq(skillQuestions.threadId, threadId));
const byBot = ({ userId, botId }: BotScope) => and(eq(skillQuestions.userId, userId), eq(skillQuestions.botId, botId));
const byQuestion = (scope: QuestionScope) => and(byThread(scope), eq(skillQuestions.id, scope.id));

export async function getSkillLearningMode(db: Database): Promise<SkillLearningMode> {
  const [row] = await db.select({ mode: skillLearningSettings.mode }).from(skillLearningSettings);
  return row?.mode ?? DEFAULT_SKILL_LEARNING_MODE;
}

// A shared lock also protects the default before there is a persisted singleton row.
export async function lockSkillLearningMode(tx: DbTransaction) {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended('ownbot.skill-learning', 0))`);
  return getSkillLearningMode(tx);
}

export function setSkillLearningMode(db: Db, mode: SkillLearningMode) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('ownbot.skill-learning', 0))`);
    const previous = await getSkillLearningMode(tx);
    await tx.insert(skillLearningSettings).values({ mode }).onConflictDoUpdate({ target: skillLearningSettings.singleton, set: { mode } });
    if ((mode === "off") !== (previous === "off")) {
      await publishThreadChangesWhere(tx, sql`exists (select 1 from ${skillQuestions} where ${skillQuestions.threadId} = ${threads.id})`);
    }
    return mode;
  });
}

export async function canManageLearnedSkill(db: Database, userId: string, botOwnerId: string): Promise<boolean> {
  if (userId !== botOwnerId) return false;
  const role = await getUserRole(db, userId);
  return role !== undefined || !await getHostOwnerId(db);
}

export async function skillQuestionBot(db: Database, scope: ThreadScope) {
  const [row] = await db.select({ botId: threads.botId }).from(threads)
    .where(and(eq(threads.id, scope.threadId), eq(threads.userId, scope.userId), isNull(threads.archivedAt)));
  const bot = row && await getAccessibleBot(db, { userId: scope.userId, botId: row.botId });
  return bot && !bot.archivedAt ? bot : undefined;
}

export async function listSkillLearningHints(db: Database, scope: BotScope & { botOwnerId: string }) {
  const canManage = await canManageLearnedSkill(db, scope.userId, scope.botOwnerId);
  const installed = canManage ? await listBotSkills(db, { userId: scope.botOwnerId, botId: scope.botId }) : [];
  const skills = installed.filter(({ enabled }) => enabled).map(({ skill, revisionId }) => ({
    skillId: skill.id, name: skill.slug, description: redactCliOutput(skill.description).slice(0, 200), revisionId,
    canUpdate: !skill.id.startsWith("builtin:") && !skill.github && revisionId === skill.latestRevisionId,
  }));
  const questions = await db.select({ name: sql<string>`${skillQuestions.draft}->>'name'`, status: skillQuestions.status,
    description: sql<string>`left(${skillQuestions.draft}->>'description', 120)` })
    .from(skillQuestions).where(byBot(scope)).orderBy(...questionOrder).limit(12);
  return { skills, questions };
}

export async function stageSkillQuestion(tx: DbTransaction, scope: ThreadScope & BotScope, draft: LearnedSkillDraft, target?: SkillReviewTarget) {
  if (draft.source.threadId !== scope.threadId || !LearnedSkillDraftSchema.safeParse(draft).success || await lockSkillLearningMode(tx) === "off") return undefined;
  // A bot lock serializes bounded retention and duplicate inserts across that actor's chats.
  const [bot] = await tx.select({ ownerId: bots.userId }).from(bots)
    .where(and(eq(bots.id, scope.botId), isNull(bots.archivedAt), botAccessCondition(scope.userId))).for("update");
  if (!bot) return undefined;
  if (!target && (isBuiltinSlug(draft.name) || (await canManageLearnedSkill(tx, scope.userId, bot.ownerId)
    && await getSkillBySlug(tx, bot.ownerId, draft.name)))) return undefined;
  const key = target ? `update:${target.skillId}:${target.revisionId}` : `create:${draft.name}`;
  const [row] = await tx.insert(skillQuestions).values({
    userId: scope.userId, botId: scope.botId, threadId: scope.threadId, key, draft, kind: target ? "update" : "create",
    targetSkillId: target?.skillId, targetRevisionId: target?.revisionId,
  }).onConflictDoNothing({ target: [skillQuestions.userId, skillQuestions.botId, skillQuestions.key] }).returning();
  if (row) {
    const old = await tx.select({ id: skillQuestions.id, threadId: skillQuestions.threadId }).from(skillQuestions)
      .where(byBot(scope)).orderBy(...questionOrder).offset(QUESTION_LIMIT);
    if (old.length) await tx.delete(skillQuestions).where(and(byBot(scope), inArray(skillQuestions.id, old.map(({ id }) => id))));
    await publishThreadChanges(tx, [row.threadId, ...old.map(({ threadId }) => threadId)]);
  }
  return row;
}

export function skillQuestionView({ id, kind, draft, status, createdAt }: Pick<SkillQuestionRow, keyof SkillQuestion>): SkillQuestion {
  return { id, kind, draft, status, createdAt: createdAt.toISOString() };
}

export async function listSkillQuestions(db: Db, scope: ThreadScope) {
  const { id, kind, draft, status, createdAt } = skillQuestions;
  const rows = await db.select({ id, kind, draft, status, createdAt }).from(skillQuestions)
    .where(byThread(scope)).orderBy(...questionOrder).limit(THREAD_QUESTION_LIMIT);
  return rows.reverse().map(skillQuestionView);
}

export async function getSkillQuestion(db: Database, scope: QuestionScope) {
  const [row] = await db.select().from(skillQuestions).where(byQuestion(scope));
  return row;
}

export async function dismissSkillQuestion(db: Db, scope: QuestionScope) {
  return db.transaction(async (tx) => {
    const [row] = await tx.update(skillQuestions).set({ status: "dismissed" })
      .where(and(byQuestion(scope), eq(skillQuestions.status, "pending"))).returning();
    if (row) await publishThreadChanges(tx, [row.threadId]);
    return row ?? getSkillQuestion(tx, scope);
  });
}

export async function installSkillQuestion(db: Db, scope: QuestionScope, input: { description: string; content: string }, automatic: boolean) {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, scope.userId)) return "not_found";
    const [thread] = await tx.select({ id: threads.id }).from(threads)
      .where(and(eq(threads.userId, scope.userId), eq(threads.id, scope.threadId), isNull(threads.archivedAt))).for("update");
    const mode = await lockSkillLearningMode(tx);
    if (mode === "off" || (automatic && mode !== "automatic")) return "disabled";
    const bot = thread && await skillQuestionBot(tx, scope);
    if (!bot || !await canManageLearnedSkill(tx, scope.userId, bot.userId)) return "not_found";
    // Follow the same thread → bot → question lock order as review and retention.
    await tx.select({ id: bots.id }).from(bots).where(eq(bots.id, bot.id)).for("update");
    const [row] = await tx.select().from(skillQuestions).where(byQuestion(scope)).for("update");
    if (!row || row.botId !== bot.id) return "not_found";
    if (row.status !== "pending") return row.status;
    const revision = { ...input, source: "bot" as const, name: row.draft.name };
    const result = row.targetSkillId && row.targetRevisionId
      ? await reviseSkill(tx, { userId: bot.userId, skillId: row.targetSkillId }, revision,
        { botId: bot.id, expectedRevision: row.targetRevisionId, requireEnabledLocal: true, skipUnchanged: true })
      : (await createSkill(tx, { ...revision, userId: bot.userId, botId: bot.id, slug: row.draft.name })).status;
    if (result === "saved" || result === "unchanged") {
      await tx.update(skillQuestions).set({ status: "saved" }).where(byQuestion(scope));
      await publishThreadChanges(tx, [row.threadId]);
      return "saved";
    }
    return result;
  });
}
