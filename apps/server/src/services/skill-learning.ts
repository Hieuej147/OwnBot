import { type Db, canManageLearnedSkill, dismissSkillQuestion, getSkillLearningMode, getSkillQuestion,
  listSkillQuestions, setSkillLearningMode, skillQuestionBot, skillQuestionView } from "@ownbot/db";
import { saveLearnedSkill } from "@ownbot/runner/services/skill-learning.ts";
export class SkillLearningError extends Error {
  constructor(readonly code: "not_found" | "forbidden" | "skill_save_conflict") {
    super(code);
    this.name = "SkillLearningError";
  }
}

export function createSkillLearningService(db: Db) {
  return {
    mode: () => getSkillLearningMode(db),
    setMode: (mode: Parameters<typeof setSkillLearningMode>[1]) => setSkillLearningMode(db, mode),
    async answer(scope: { userId: string; threadId: string; id: string }, decision: "save" | "dismiss") {
      const [bot, question] = await Promise.all([skillQuestionBot(db, scope), getSkillQuestion(db, scope)]);
      if (!bot || !question || question.botId !== bot.id) throw new SkillLearningError("not_found");
      if (decision === "save") {
        if (!await canManageLearnedSkill(db, scope.userId, bot.userId)) throw new SkillLearningError("forbidden");
        const result = await saveLearnedSkill(db, question, false);
        if (result === "not_found") throw new SkillLearningError("not_found");
        if (result === "policy_denied" || result === "hand_off_required") throw new SkillLearningError("forbidden");
        if (result !== "saved" && result !== "dismissed") throw new SkillLearningError("skill_save_conflict");
        return skillQuestionView({ ...question, status: result });
      }
      const updated = await dismissSkillQuestion(db, scope);
      if (!updated) throw new SkillLearningError("not_found");
      return skillQuestionView(updated);
    },
  };
}

export async function threadSkillLearning(db: Db, scope: { userId: string; threadId: string }) {
  const questions = await listSkillQuestions(db, scope);
  if (!questions.length) return undefined;
  const bot = await skillQuestionBot(db, scope);
  if (!bot) return undefined;
  const canSave = await getSkillLearningMode(db) !== "off" && await canManageLearnedSkill(db, scope.userId, bot.userId);
  return { canSave, questions };
}
