import { skillProblem } from "@ownbot/client-core";
import { useQuery } from "@tanstack/react-query";
import { ApiError } from "../api/client";
import { getSkill, getSkillRevision, listBotSkills, listSkills } from "../api/skills";
export { copySkill, deleteSkill, pinBotSkill, previewGithubSkill, previewSkillUpload, saveGithubSkill, saveSkill, saveSkillUpload, setBotSkill } from "../api/skills";

export const skillQueries = ["skills"] as const;

export function useSkills(enabled = true) {
  return useQuery({ queryKey: [...skillQueries, "library"], queryFn: listSkills, enabled });
}

export function useSkill(skillId: string) {
  return useQuery({ queryKey: [...skillQueries, "skill", skillId], queryFn: () => getSkill(skillId) });
}

export function useSkillRevision(skillId: string, revisionId: string) {
  return useQuery({
    queryKey: [...skillQueries, "revision", skillId, revisionId],
    queryFn: () => getSkillRevision(skillId, revisionId),
    staleTime: Infinity,
  });
}

export function useBotSkills(botId: string) {
  return useQuery({ queryKey: [...skillQueries, "bot", botId], queryFn: () => listBotSkills(botId) });
}

export function skillErrorText(error: unknown): string {
  const body = error instanceof ApiError ? error.body as { error?: string; reason?: string } | null : null;
  return skillProblem(body?.error, body?.reason);
}
