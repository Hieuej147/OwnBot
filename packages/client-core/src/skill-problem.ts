/** What a refused skill change means for the person. */
export function skillProblem(code: string | undefined, reason: string | undefined): string {
  switch (code) {
    case "invalid_skill": return reason ?? "Check the SKILL.md frontmatter and content.";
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
