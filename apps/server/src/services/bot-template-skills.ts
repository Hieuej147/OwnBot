import { SKILL_MAX_BYTES, prepareSkillMarkdown, renameSkillMarkdown, type BotTemplate, type SkillFiles } from "@ownbot/contracts";
import { skillContentDigest, validateSkillFiles } from "../../../../packages/contracts/src/skills.node.ts";

type TemplateSkill = BotTemplate["skills"][number];
type EmbeddedSkill = Extract<TemplateSkill, { kind: "embedded" }>;

export function prepareTemplateSkill(skill: EmbeddedSkill) {
  const markdown = prepareSkillMarkdown(skill.markdown, skill.slug);
  if ("error" in markdown) return markdown;
  const files: SkillFiles = Object.fromEntries(Object.entries(skill.files ?? {}).map(([path, text]) => [path, Buffer.from(text).toString("base64")]));
  const error = validateSkillFiles(markdown.content, files);
  if (error) return { error };
  return { ...markdown, slug: skill.slug, files };
}

export type PreparedTemplateSkill = Exclude<ReturnType<typeof prepareTemplateSkill>, { error: string }>;
type PinnedSkill = { skillId: string; revisionId: string };

export async function resolveTemplateSkill(
  skill: PreparedTemplateSkill,
  reserved: ReadonlySet<string>,
  lookup: (slug: string, digest: string) => Promise<PinnedSkill | "occupied" | undefined>,
) {
  for (let number = 1; ; number++) {
    const suffix = `-${number}`;
    const slug = number === 1 ? skill.slug : skill.slug.slice(0, 64 - suffix.length) + suffix;
    if (number !== 1 && reserved.has(slug)) continue;
    const renamed = number === 1 ? skill : renameSkillMarkdown(skill.content, slug);
    if ("error" in renamed) return renamed;
    if (Buffer.byteLength(renamed.content) > SKILL_MAX_BYTES) return { error: "Renaming would exceed the SKILL.md size limit." };
    const found = await lookup(slug, skillContentDigest(renamed.content, skill.files));
    if (found === "occupied") continue;
    if (found) return { slug, pin: found };
    return { slug, create: { slug, name: slug, description: skill.description, content: renamed.content, files: skill.files } };
  }
}

export function exportTemplateFiles(files: SkillFiles): Record<string, string> | undefined {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    const entries = Object.entries(files).map(([path, content]) => {
      const text = decoder.decode(Buffer.from(content, "base64"));
      if (text.includes("\u0000")) throw new Error("A skill file contains a null byte.");
      return [path, text] as const;
    });
    return Object.fromEntries(entries);
  } catch {
    return undefined;
  }
}
