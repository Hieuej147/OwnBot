import type { CatalogSource } from "@ownbot/contracts";

const pstackCautions = new Map([
  ["pstack-make-bot-ui", "Uses a Grok Bot webhook workflow."],
  ["pstack-ketchup", "Refers to a pstack slash command."],
  ["pstack-poteto-help", "Refers to Cursor setup and pstack slash commands."],
  ["pstack-automate-me", "Expects access to agent transcripts and subagents."],
  ["pstack-recall", "Expects access to agent transcripts and subagents."],
  ["pstack-reflect", "Expects access to agent transcripts and subagents."],
  ["pstack-swarm", "Expects Cursor cloud agents or Task subagents."],
  ...[
    "arena", "create-verification-skill", "how", "interrogate", "maintain-verification-skill",
    "no-comments", "poteto-mode", "setup-pstack", "show-me-your-work", "why",
  ].map((name) => [`pstack-${name}`, "Expects subagents or tools specific to Cursor."] as const),
]);

export default function SkillCompatibilityNote({ slug, source }: { slug: string; source?: CatalogSource }) {
  const note = source === "pstack" && pstackCautions.get(slug);
  return note ? <p className="text-xs text-muted-foreground"><strong>May not fit OwnBot.</strong> {note}</p> : null;
}
