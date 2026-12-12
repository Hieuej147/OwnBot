import { SkillLearningSettingsSchema, SkillQuestionSchema, type SkillLearningMode } from "@ownbot/contracts";
import { apiJson } from "./client";

const settings = "/api/admin/host/skill-learning";
const json = (method: string, body: object) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export const getSkillLearning = async () => SkillLearningSettingsSchema.parse(await apiJson(settings));
export const setSkillLearning = async (mode: SkillLearningMode) =>
  SkillLearningSettingsSchema.parse(await apiJson(settings, json("PUT", { mode })));

export async function answerSkillQuestion(threadId: string, id: string, decision: "save" | "dismiss") {
  const path = `/api/threads/${encodeURIComponent(threadId)}/skill-questions/${encodeURIComponent(id)}`;
  return SkillQuestionSchema.parse(await apiJson(path, json("POST", { decision })));
}
