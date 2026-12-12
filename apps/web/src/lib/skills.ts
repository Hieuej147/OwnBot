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
  switch (body?.error) {
    case "invalid_skill": return body.reason ?? "Check the SKILL.md frontmatter and content.";
    case "skill_slug_taken": return "A skill with that slug already exists.";
    case "revision_conflict": return "The skill changed after preview. Preview it again before saving.";
    case "read_only": return "Built-in skills are read-only. Copy this skill to customize it.";
    case "skill_limit": return "Your library already has 200 skills.";
    case "bot_skill_limit": return "This bot already has 32 enabled skills.";
    case "bot_archived": return "This bot is archived.";
    case "not_found": return "This skill, bot, or revision is no longer available.";
    default: return "Could not save your change. Try again.";
  }
}
