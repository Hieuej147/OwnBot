import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CatalogCategory, type CatalogSource } from "@ownbot/contracts";
import { prepareSkillPackage } from "../../../contracts/src/skills.node.ts";

const root = fileURLToPath(new URL("../../builtin-catalog/third-party/", import.meta.url));
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readPackage(directory: string, prefix = ""): [string, Buffer][] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    const relative = prefix + entry.name;
    if (entry.isDirectory()) return readPackage(path, `${relative}/`);
    if (!entry.isFile()) throw new Error(`Unsupported built-in skill file: ${relative}`);
    const bytes = readFileSync(path);
    if (bytes.includes(0)) throw new Error(`Built-in skill file is not text: ${relative}`);
    utf8.decode(bytes);
    return [[relative, bytes]];
  });
}

function pstackMarkdown(markdown: string, slug: string): string {
  // Preserve the vendored file. OwnBot publishes its namespaced name and only supported frontmatter.
  const match = /^(---\r?\n)([\s\S]*?)(^---\r?\n[\s\S]*)/m.exec(markdown);
  if (!match || match.index !== 0) throw new Error(`Missing pstack frontmatter: ${slug}`);
  const opening = match[1]!;
  const header = match[2]!;
  const rest = match[3]!;
  const normalized = header.replace(/^name: [^\r\n]*/m, `name: ${slug}`)
    .replace(/^(?:disable-model-invocation|mode|icon|color|reminder|paths):[^\r\n]*\r?\n/gm, "");
  // Express the TypeScript non-null assertion in prose because the parser rejects ! before a backtick.
  const body = slug === "pstack-typescript-best-practices" ? rest.replace("the loose type forces `!`", "the loose type forces a non-null assertion") : rest;
  return opening + normalized + body;
}

type Vendor = Exclude<CatalogSource, "ownbot">;

function loadSkill(source: Vendor, name: string, category: CatalogCategory) {
  const directory = join(root, source);
  const slug = source === "pstack" ? `pstack-${name}` : name;
  try {
    const entries = new Map(readPackage(join(directory, "skills", name)));
    const markdown = entries.get("SKILL.md");
    if (source === "pstack" && markdown) entries.set("SKILL.md", Buffer.from(pstackMarkdown(utf8.decode(markdown), slug)));
    const licenses = source === "pstack" ? ["LICENSE", "NOTICE.md"] : ["APACHE-2.0.txt", "NOTICE.md"];
    for (const file of licenses) entries.set(file, readFileSync(join(directory, file)));
    const { name: preparedName, ...version } = prepareSkillPackage(entries);
    if (preparedName !== slug) throw new Error("The frontmatter name differs from the built-in slug.");
    return { slug, catalog: { category, source }, versions: [version] };
  } catch (cause) {
    throw new Error(`Invalid built-in skill ${slug}`, { cause });
  }
}

export const thirdPartySkills = [
  ...readdirSync(join(root, "pstack", "skills")).sort().map((name) => loadSkill("pstack", name, "coding")),
  loadSkill("openai", "secure-code-guidance", "coding"),
  loadSkill("openai", "repository-threat-model", "coding"),
  loadSkill("anthropic", "distinctive-frontend-design", "design"),
  loadSkill("anthropic", "internal-communications", "writing"),
  loadSkill("anthropic", "decision-quality-check", "productivity"),
];
