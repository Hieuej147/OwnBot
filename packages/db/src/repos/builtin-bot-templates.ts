import { BOT_TEMPLATE_FORMAT, BOT_TEMPLATE_VERSION, avatarFromSeedV2, type BotTemplate } from "@ownbot/contracts";
import { ownCatalogTemplates, type BuiltinTemplateEntry } from "../builtin-catalog/own-templates.ts";

const entries: readonly BuiltinTemplateEntry[] = [
  {
    id: "research", name: "Research Assistant", title: "Researcher", seed: "1a2b3c", skills: ["compare-sources"], category: "research",
    description: "Answer research questions with verifiable evidence.",
    instructions: "Clarify the research question and scope. Start with primary sources when available, track dates, and show where sources agree or differ. Link each major finding to its evidence.",
  },
  {
    id: "writing", name: "Writing Partner", title: "Writer and editor", seed: "7a8b9c", skills: ["weekly-report"], category: "writing",
    description: "Drafts, edits, and polishes text for its intended audience.",
    instructions: "Help the user communicate clearly. Ask about audience, purpose, and tone when they affect the result. Preserve the author's meaning when editing, and lead with the proposed text.",
  },
  {
    id: "code-review", name: "Code Reviewer", title: "Pull request reviewer", seed: "4d5e6f", skills: ["review-pull-request"], category: "coding",
    description: "Review code changes for actionable defects and missing coverage.",
    instructions: "Read the diff and relevant callers. Prioritize defects by impact, cite specific locations, and explain the conditions that trigger each issue. Verify what you can within the user's scope.",
  },
  {
    id: "planner", name: "Planner", title: "Task planner", seed: "a1b2c3", skills: ["plan-a-task"], category: "productivity",
    description: "Turn a goal into a practical plan with clear next steps.",
    instructions: "Define success, identify constraints and dependencies, and suggest an order of work. Keep separate track of decisions that need input and steps the user can start now.",
  },
  ...ownCatalogTemplates,
];

export const builtinBotTemplates = entries.map((entry) => {
  const { color, ...parts } = avatarFromSeedV2(entry.seed);
  const template: BotTemplate = {
    format: BOT_TEMPLATE_FORMAT, version: BOT_TEMPLATE_VERSION, name: entry.name, title: entry.title,
    description: entry.description, instructions: entry.instructions, color, avatar: { ...parts, seed: entry.seed },
    skills: entry.skills.map((slug) => ({ kind: "builtin", id: `builtin:${slug}` })), routines: entry.routines ?? [],
  };
  return {
    id: entry.id,
    category: entry.category,
    template,
  };
});
