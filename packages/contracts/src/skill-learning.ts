import { z } from "zod";
import { redactCliOutput } from "./step-label.ts";
import { SkillSlugSchema } from "./skills.ts";

export const SKILL_LEARNING_MODES = ["automatic", "ask", "off"] as const;
export const SkillLearningModeSchema = z.enum(SKILL_LEARNING_MODES);
export type SkillLearningMode = z.infer<typeof SkillLearningModeSchema>;
export const DEFAULT_SKILL_LEARNING_MODE: SkillLearningMode = "automatic";
export const SkillLearningSettingsSchema = z.object({ mode: SkillLearningModeSchema }).strict();

const text = (limit: number) => z.string().trim().min(1).max(limit).refine((value) =>
  !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value) && !value.includes("[redacted]") && redactCliOutput(value) === value,
"Use a single line of text without secrets.");

export const SkillProcedureSchema = z.object({
  name: SkillSlugSchema,
  description: text(320),
  whenToUse: text(320),
  steps: z.array(text(280)).min(1).max(6),
  inputs: z.array(text(200)).max(6).optional(),
  checks: z.array(text(200)).max(4),
  askFirst: z.array(text(200)).max(3),
}).strict();

export type SkillProcedure = z.infer<typeof SkillProcedureSchema>;

const learnedSource = z.object({ threadId: z.string().uuid(), turnIds: z.array(z.string().uuid()).min(1).max(40) }).strict();
export const DraftSkillSchema = SkillProcedureSchema.extend({
  source: z.union([learnedSource, z.literal("teach_task")]),
}).strict();
export type DraftSkill = z.infer<typeof DraftSkillSchema>;

export const LearnedSkillDraftSchema = DraftSkillSchema.extend({ source: learnedSource });
export type LearnedSkillDraft = z.infer<typeof LearnedSkillDraftSchema>;

export const SkillReviewSuggestionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("create"), draft: SkillProcedureSchema }).strict(),
  z.object({ kind: z.literal("update"), skillId: z.string().uuid(), draft: SkillProcedureSchema }).strict(),
]);
export type SkillReviewSuggestion = z.infer<typeof SkillReviewSuggestionSchema>;

export const SKILL_QUESTION_STATUSES = ["pending", "saved", "dismissed"] as const;
export const SkillQuestionSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(["create", "update"]),
  draft: LearnedSkillDraftSchema,
  status: z.enum(SKILL_QUESTION_STATUSES),
  createdAt: z.string().datetime(),
}).strict();
export type SkillQuestion = z.infer<typeof SkillQuestionSchema>;
export const SkillQuestionsSchema = z.array(SkillQuestionSchema);
export const ThreadSkillLearningSchema = z.object({ canSave: z.boolean(), questions: SkillQuestionsSchema }).strict();
export const AnswerSkillQuestionSchema = z.object({ decision: z.enum(["save", "dismiss"]) }).strict();
