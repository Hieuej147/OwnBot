import { createHash } from "node:crypto";
import {
  SKILL_FILE_MAX_BYTES, SKILL_MAX_BYTES, SKILL_PACKAGE_MAX_BYTES, SKILL_PACKAGE_MAX_FILES, isSkillPath, prepareSkillMarkdown,
  type NativeSkillSnapshot, type SkillFiles,
} from "./skills.ts";

type SkillIdentity = Pick<NativeSkillSnapshot["skills"][number], "slug" | "revisionId" | "contentDigest">;

const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function skillFileList(files: SkillFiles = {}) {
  return Object.keys(files).sort().map((path) => {
    const bytes = Buffer.from(files[path]!, "base64");
    return { path, size: bytes.length, sha256: sha256(bytes) };
  });
}

export function skillContentDigest(content: string, files?: SkillFiles): string {
  const entries = skillFileList(files);
  // Preserve the digest (and valid provider sessions) of Markdown-only revisions.
  return entries.length ? sha256(JSON.stringify([sha256(content), entries.map(({ path, sha256 }) => [path, sha256])])) : sha256(content);
}

export function validateSkillFiles(content: string, files: SkillFiles = {}): string | undefined {
  const entries = Object.entries(files);
  if (entries.length + 1 > SKILL_PACKAGE_MAX_FILES) return "A skill may contain at most 200 files.";
  const paths = new Map([["skill.md", "SKILL.md"]]);
  const folders = new Map<string, string>();
  let total = Buffer.byteLength(content);
  for (const [path, encoded] of entries) {
    if (!isSkillPath(path)) return `Unsafe skill file path: ${path}`;
    if (path.includes("/") && path.split("/").some((part) => part.toLowerCase() === "skill.md")) return `Nested skill path: ${path}`;
    if (encoded.length > Math.ceil(SKILL_FILE_MAX_BYTES / 3) * 4) return `Skill file exceeds 2 MiB: ${path}`;
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length > SKILL_FILE_MAX_BYTES || bytes.toString("base64") !== encoded) return `Invalid skill file bytes: ${path}`;
    if (isArchive(bytes)) return `Nested archives are forbidden: ${path}`;
    total += bytes.length;
    if (total > SKILL_PACKAGE_MAX_BYTES) return "A skill may contain at most 10 MiB of data.";
    const key = path.normalize("NFC").toLowerCase();
    if (paths.has(key) || folders.has(key)) return `Conflicting skill file path: ${path}`;
    paths.set(key, path);
    let parent = path;
    while (parent.includes("/")) {
      parent = parent.slice(0, parent.lastIndexOf("/"));
      const key = parent.normalize("NFC").toLowerCase();
      if (paths.has(key) || (folders.has(key) && folders.get(key) !== parent)) return `Conflicting skill file path: ${path}`;
      folders.set(key, parent);
    }
  }
}

function isArchive(bytes: Buffer): boolean {
  const header = bytes.subarray(0, 8).toString("hex");
  return /^(?:504b(?:0304|0506|0708)|1f8b08|377abcaf271c|526172211a07|425a68|fd377a585a00|28b52ffd)/.test(header) ||
    bytes.toString("ascii", 257, 262) === "ustar";
}

export function prepareSkillPackage(entries: ReadonlyMap<string, Uint8Array>) {
  const markdown = entries.get("SKILL.md");
  if (!markdown || markdown.length > SKILL_MAX_BYTES) throw new Error("The package must contain SKILL.md of at most 256 KiB.");
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(markdown);
  } catch {
    throw new Error("SKILL.md must contain valid UTF-8.");
  }
  const prepared = prepareSkillMarkdown(content);
  if ("error" in prepared) throw new Error(prepared.error);
  const files = Object.fromEntries([...entries].filter(([path]) => path !== "SKILL.md")
    .map(([path, bytes]) => [path, Buffer.from(bytes).toString("base64")]));
  const invalid = validateSkillFiles(content, files);
  if (invalid) throw new Error(invalid);
  return { ...prepared, files };
}

/** Read bounded network or workspace input, including peers without Content-Length. */
export async function readSkillBytes(stream: ReadableStream<Uint8Array> | null, max: number, declared?: number): Promise<Buffer> {
  if (declared !== undefined && (!Number.isSafeInteger(declared) || declared < 0 || declared > max)) {
    await stream?.cancel();
    throw new Error("Skill file or upload exceeds the size limit.");
  }
  if (!stream) return Buffer.alloc(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max || (declared !== undefined && size > declared)) throw new Error("Skill file or upload exceeds the size limit.");
      chunks.push(value);
    }
    if (declared !== undefined && size !== declared) throw new Error("Skill file size changed while it was read.");
    return Buffer.concat(chunks, size);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function verifySkillPackage(skill: { slug: string; content: string; files?: SkillFiles; contentDigest: string }) {
  const prepared = prepareSkillMarkdown(skill.content, skill.slug);
  if ("error" in prepared || prepared.warnings.length || validateSkillFiles(skill.content, skill.files) ||
      skillContentDigest(skill.content, skill.files) !== skill.contentDigest) return undefined;
  return { name: prepared.name, description: prepared.description };
}

export function skillsDigest(skills: readonly SkillIdentity[]): string {
  const entries = skills.map(({ slug, revisionId, contentDigest }) => [slug, revisionId, contentDigest]).sort();
  return skillContentDigest(JSON.stringify(entries));
}

export function canResumeWithSkills(previous: string | undefined, current: string): boolean {
  return (previous ?? skillsDigest([])) === current;
}
