import { formatSkillMarkdown, type CatalogCategory, type CatalogSource, type SkillFiles } from "@ownbot/contracts";
import { skillContentDigest } from "../../../contracts/src/skills.node.ts";
import { ownCatalogSkills } from "../builtin-catalog/own-skills.ts";
import { thirdPartySkills } from "../builtin-catalog/third-party.ts";

// Append a version when updating a built-in so existing pins can still resolve.
type BuiltinVersion = { description: string } & ({ body: string } | { content: string; files: SkillFiles });
type BuiltinDefinition = {
  slug: string;
  catalog: { category: CatalogCategory; source: CatalogSource };
  versions: readonly BuiltinVersion[];
};

const definitions: readonly BuiltinDefinition[] = [
  {
    slug: "weekly-report",
    catalog: { category: "writing", source: "ownbot" },
    versions: [{
      description: "Write a concise weekly status report from notes and evidence.",
      body: "Identify the reporting dates and audience. Group completed work by outcome and give a concrete result for each. List open risks with an owner or decision needed, then state the next week's priorities. Flag missing evidence and avoid estimating progress from activity alone.\n",
    }],
  },
  {
    slug: "review-pull-request",
    catalog: { category: "coding", source: "ownbot" },
    versions: [{
      description: "Review a pull request for defects and missing coverage.",
      body: "Read the change and its surrounding callers. Follow the changed behavior from its entry point and check errors, input boundaries, and compatibility. Report each actionable defect with a file location, a triggering scenario, and its impact. Call out any verification you could not perform.\n",
    }],
  },
  {
    slug: "plan-a-task",
    catalog: { category: "productivity", source: "ownbot" },
    versions: [{
      description: "Turn a request into an actionable task plan.",
      body: "State the intended outcome and how to verify it. Break the work into steps in dependency order. Identify decisions that need input and assumptions you can test. Put risky or uncertain work early, and give each step a concrete completion condition.\n",
    }],
  },
  {
    slug: "compare-sources",
    catalog: { category: "research", source: "ownbot" },
    versions: [{
      description: "Compare evidence from several sources and document disagreements.",
      body: "Record each source's author, publication date, and claim. Trace repeated claims to their original evidence. Compare scope and methods before resolving differences. Mark unanswered questions and cite the sources for each finding.\n",
    }],
  },
  ...ownCatalogSkills.map(({ slug, category, description, body }): BuiltinDefinition => ({
    slug, catalog: { category, source: "ownbot" }, versions: [{ description, body }],
  })),
  ...thirdPartySkills,
];

export const builtinSkills = definitions.map(({ slug, catalog, versions }) => {
  const createdAt = new Date(0);
  const revisions = versions.map((version, index) => {
    const content = "content" in version ? version.content : formatSkillMarkdown(slug, version.description, version.body);
    const files = "files" in version ? version.files : {};
    const contentDigest = skillContentDigest(content, files);
    return { revisionId: contentDigest, contentDigest, number: index + 1, content, files, source: "builtin" as const, createdAt, github: null };
  }).reverse();
  const revision = revisions[0]!;
  return {
    id: `builtin:${slug}`, slug, name: slug, description: versions.at(-1)!.description, catalog, readOnly: true as const, github: null,
    latestRevisionId: revision.revisionId, latestRevisionNumber: revision.number, createdAt, updatedAt: createdAt, revision, revisions,
  };
});

export const builtinSkill = (id: string) => builtinSkills.find((skill) => skill.id === id);
export const isBuiltinSlug = (slug: string) => !!builtinSkill(`builtin:${slug}`);
