import { z } from "zod";
import { CatalogCategorySchema, CatalogSourceSchema } from "./builtin-catalog.ts";

export const SKILL_MAX_BYTES = 256 * 1024;
export const SKILL_FILE_MAX_BYTES = 2 * 1024 * 1024;
export const SKILL_PACKAGE_MAX_BYTES = 10 * 1024 * 1024;
export const SKILL_PACKAGE_MAX_FILES = 200;
export const SKILL_UPLOAD_MAX_BYTES = SKILL_PACKAGE_MAX_BYTES + 1024 * 1024;
export const SKILL_LIBRARY_LIMIT = 200;
export const BOT_SKILLS_LIMIT = 32;
export const READ_SKILL_TOOL = "read_skill";
export const LIST_SKILLS_TOOL = "list_skills";
export const READ_SKILL_FILE_TOOL = "read_skill_file";
export const SKILL_READ_TOOLS = [LIST_SKILLS_TOOL, READ_SKILL_TOOL, READ_SKILL_FILE_TOOL] as readonly string[];
export const CREATE_SKILL_TOOL = "create_skill";
export const UPDATE_SKILL_TOOL = "update_skill";
export const SKILL_WRITE_TOOLS = [CREATE_SKILL_TOOL, UPDATE_SKILL_TOOL] as readonly string[];
// Account for JSON escaping and the supporting file paths as well as content bytes.
export const SKILL_TOOL_ARGUMENT_MAX_BYTES = SKILL_PACKAGE_MAX_BYTES * 6 + 1024 * 1024;
export const SKILL_PROVIDER_RESPONSE_MAX_BYTES = SKILL_FILE_MAX_BYTES * 8 + 16 * 1024;
export const SkillSlugSchema = z.string().min(1).max(64).regex(/^[a-z0-9-]+$/);
export const SkillSourceSchema = z.enum(["paste", "upload", "github", "bot", "builtin"]);
export const SkillIdSchema = z.union([z.string().uuid(), z.string().regex(/^builtin:[a-z0-9-]{1,64}$/)]);
export const SkillDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const GithubCommitSchema = z.string().regex(/^[a-f0-9]{40}$/);
export const SkillGithubSourceSchema = z.object({ url: z.string().max(2048), commit: GithubCommitSchema, path: z.string().max(1024) });
export type SkillGithubSource = z.infer<typeof SkillGithubSourceSchema>;
export type SkillFiles = Record<string, string>;
export const SkillFileInfoSchema = z.object({ path: z.string(), size: z.number().int().nonnegative(), sha256: SkillDigestSchema });
export const SkillFileListSchema = z.array(SkillFileInfoSchema);
const skillWarnings = { warnings: z.array(z.string()).optional() };
export const SkillApprovalPreviewSchema = z.object({
  name: SkillSlugSchema, description: z.string().max(2048), content: z.string().max(SKILL_MAX_BYTES), files: SkillFileListSchema.max(SKILL_PACKAGE_MAX_FILES),
  ...skillWarnings,
});
export type SkillApprovalPreview = z.infer<typeof SkillApprovalPreviewSchema>;
const description = z.string().min(1).refine((value) => [...value].length <= 1024);
const revisionFields = {
  revisionId: z.union([z.string().uuid(), SkillDigestSchema]),
  number: z.number().int().positive(),
  contentDigest: SkillDigestSchema,
};

export const WriteSkillRevisionSchema = z.object({
  content: z.string().min(1).max(SKILL_MAX_BYTES),
  source: z.enum(["paste", "upload"]),
}).strict();
export const CreateSkillSchema = WriteSkillRevisionSchema.extend({ slug: SkillSlugSchema });
export const SetBotSkillSchema = z.object({ enabled: z.boolean(), revisionId: z.string().optional() }).strict();
export const PinSkillSchema = z.object({ revisionId: z.string() }).strict();

const SkillSummarySchema = z.object({
  id: SkillIdSchema,
  slug: SkillSlugSchema,
  name: SkillSlugSchema,
  description,
  latestRevisionId: revisionFields.revisionId,
  latestRevisionNumber: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
  readOnly: z.boolean().optional(),
  catalog: z.object({ category: CatalogCategorySchema, source: CatalogSourceSchema }).optional(),
  github: SkillGithubSourceSchema.nullable().optional(),
});
const revisionMetadata = z.object({ ...revisionFields, source: SkillSourceSchema, createdAt: z.string(), github: SkillGithubSourceSchema.nullable().optional() });
export const SkillRevisionSchema = revisionMetadata.extend({ content: z.string(), files: SkillFileListSchema });
export const SkillDetailSchema = SkillSummarySchema.extend({ revisions: z.array(revisionMetadata) });
export const SkillWriteResultSchema = SkillDetailSchema.extend(skillWarnings);
export const SkillListSchema = z.object({ skills: z.array(SkillSummarySchema), githubImportEnabled: z.boolean().optional() });
export const BotSkillListSchema = z.object({
  skills: z.array(z.object({
    skill: SkillSummarySchema,
    enabled: z.boolean(),
    revisionId: revisionFields.revisionId,
    revisionNumber: revisionFields.number,
  })),
});

export type SkillSummary = z.infer<typeof SkillSummarySchema>;
export type WriteSkillRevision = z.infer<typeof WriteSkillRevisionSchema>;
export type SkillSource = z.infer<typeof SkillSourceSchema>;
export type SetBotSkill = z.infer<typeof SetBotSkillSchema>;

export const SkillImportConfirmationSchema = z.object({ digest: SkillDigestSchema, expectedRevisionId: z.string().uuid().nullable() }).strict();
export const SkillImportPreviewSchema = z.object({
  kind: z.literal("preview"), name: SkillSlugSchema, description, content: z.string(), files: SkillFileListSchema,
  digest: SkillDigestSchema, github: SkillGithubSourceSchema.optional(),
  previous: z.object({ number: z.number(), revisionId: z.string().uuid(), content: z.string(), files: SkillFileListSchema }).nullable(),
  ...skillWarnings,
});
export const SkillImportResultSchema = z.union([SkillImportPreviewSchema, z.object({
  kind: z.literal("choices"), commit: GithubCommitSchema, paths: z.array(z.string()).max(100),
})]);
export type SkillImportPreview = z.infer<typeof SkillImportPreviewSchema>;
export type SkillImportConfirmation = z.infer<typeof SkillImportConfirmationSchema>;
export const SkillImportSaveSchema = z.object({ status: z.enum(["saved", "unchanged"]), skill: SkillDetailSchema, ...skillWarnings });

/** Paths are portable, relative, and safe to materialize on a case-insensitive filesystem. */
export function isSkillPath(path: string): boolean {
  return path.length <= 1024 && !/[\\:\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(path) && path.split("/").every((part) =>
    part.length > 0 && measure.encode(part).length <= 255 && !part.startsWith(".") && !/[ .]$|^[ ]/.test(part) && part !== "__proto__" &&
    !/^(?:credentials|id_(?:rsa|dsa|ecdsa|ed25519)|secrets?(?:[._-]|$)|private[._-]?key|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))/i.test(part) &&
    !/\.(?:pem|key|pfx|p12|zip|zipx|tar|tgz|gz|bz2|tbz2?|xz|txz|zst|7z|rar|jar|war|apk|iso)$/i.test(part));
}

const measure = new TextEncoder();
const scalar = (value: string): string | undefined => {
  if (value.startsWith('"')) {
    const quoted = /^("(?:[^"\\]|\\.)*")(?:[ \t]+#.*)?$/.exec(value);
    if (!quoted) return undefined;
    try {
      const decoded: unknown = JSON.parse(quoted[1]!);
      return typeof decoded === "string" ? decoded : undefined;
    } catch {
      return undefined;
    }
  }
  const quoted = /^'((?:[^']|'')*)'(?:[ \t]+#.*)?$/.exec(value);
  if (quoted) return quoted[1]!.replaceAll("''", "'");
  const plain = value.replace(/[ \t]#.*$/, "").trimEnd();
  // Accept plain and quoted strings and literal/folded blocks. Disallow YAML tags,
  // anchors, flow objects, and implicit scalars where the native parsers can disagree.
  if (!plain || /^[-?:](?:\s|$)|^[!&*{}\[\],#|>@`%'"~]|:\s|:$/.test(plain) ||
      /^(?:true|false|null|yes|no|on|off|y|n|[+-]?(?:\d[\d_.]*|\.(?:inf|nan)))$/i.test(plain)) return undefined;
  return plain;
};

const shellInterpolation = /![^\S\r\n]*\x60|(?:\x60{3,}|~{3,})[^\S\r\n]*!/;

function blockScalar(lines: string[], style: string, options: string): string | undefined {
  const first = lines.find((line) => line.trim());
  const explicitIndent = options.match(/[1-9]/)?.[0];
  const indent = explicitIndent ? Number(explicitIndent) : first?.match(/^ +/)?.[0].length ?? 0;
  const padding = " ".repeat(indent);
  if (!indent || lines.some((line) => line.trim() && !line.startsWith(padding))) return undefined;
  const body = lines.map((line) => line.trim() ? line.slice(indent) : "");
  let trailing = 0;
  while (body.at(-1) === "") { trailing++; body.pop(); }
  let text = "";
  let previous = "";
  let blanks = 0;
  for (const part of body) {
    if (part === "") { blanks++; continue; }
    if (style === "|" || !previous || /^\s/.test(previous) || /^\s/.test(part)) {
      text += "\n".repeat(blanks + Number(!!previous));
    } else {
      text += blanks ? "\n".repeat(blanks) : " ";
    }
    text += part;
    previous = part;
    blanks = 0;
  }
  if (text && !options.includes("-")) text += "\n".repeat(options.includes("+") ? trailing + 1 : 1);
  return text;
}

const blankOrComment = /^[ \t]*(?:#.*)?$/;
const blockHeader = /^([|>])([1-9][+-]?|[+-][1-9]?|)(?:[ \t]+#.*)?$/;
const mappingField = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^ \t].*?):(?:[ \t]+(.*)|$)/;
const quotedMappingKey = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')$/;
const standardFields = new Set(["name", "description", "license", "compatibility", "metadata", "allowed-tools"]);
const allowedToolsWarning = "allowed-tools was removed: OwnBot Approvals decide tool access.";

function indentedEnd(lines: string[], start: number, indent: number): number {
  const padding = " ".repeat(indent + 1);
  let end = start;
  while (end < lines.length && (!lines[end]!.trim() || lines[end]!.startsWith(padding))) end++;
  return end;
}

function stringValue(raw: string, continuation: string[] = [], indent = 0): string | undefined {
  const block = blockHeader.exec(raw);
  return block ? blockScalar(continuation.map((line) => line.slice(indent)), block[1]!, block[2]!) : scalar(raw);
}

function standardString(value: string | undefined, max: number): value is string {
  return value !== undefined && !/[\u0000\uD800-\uDFFF]/u.test(value) && [...value].length <= max;
}

function strictScalar(raw: string): string | undefined {
  // Extra implicit types used by YAML parsers for plain keys and values.
  const plain = raw.replace(/[ \t]#.*$/, "").trimEnd();
  if (/^(?:<<|=)$|^\d{4}-\d{1,2}-\d{1,2}(?:[t \t].*)?$/i.test(plain) ||
      /^[+-]?(?:0[xob][0-9a-f_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:e[+-]?[\d_]+)?|\d[\d_]*(?::\d[\d_]*(?:\.[\d_]*)?)+)$/i.test(plain)) return undefined;
  return scalar(raw);
}

function mappingKey(raw: string): string | undefined {
  if (/^["']/.test(raw) ? !quotedMappingKey.test(raw) : /[ \t]#/.test(raw)) return undefined;
  return strictScalar(raw);
}

function validMetadata(raw: string, lines: string[]): boolean {
  if (/^\{\}(?:[ \t]+#.*)?$/.test(raw)) return lines.every((line) => blankOrComment.test(line));
  if (raw && !raw.startsWith("#")) return false;
  const first = lines.find((line) => !blankOrComment.test(line));
  const padding = first?.match(/^ +/)?.[0];
  if (!padding) return false;
  const keys = new Set<string>();
  for (let index = 0; index < lines.length;) {
    const line = lines[index++]!;
    if (blankOrComment.test(line)) continue;
    const field = line.startsWith(padding) && mappingField.exec(line.slice(padding.length));
    if (!field) return false;
    const key = mappingKey(field[1]!.trimEnd());
    if (!standardString(key, 64) || keys.has(key) || keys.size === 32) return false;
    const raw = (field[2] ?? "").trimEnd();
    const block = blockHeader.test(raw);
    const end = block ? indentedEnd(lines, index, padding.length) : index;
    const value = block ? stringValue(raw, lines.slice(index, end), padding.length) : strictScalar(raw);
    if (!standardString(value, 1024)) return false;
    keys.add(key);
    index = end;
  }
  return true;
}

type MarkdownRange = { start: number; end: number };
type SkillMarkdownMetadata = { name: string; description: string };
type SkillMarkdownInspection = SkillMarkdownMetadata & {
  allowedTools?: MarkdownRange;
  nameRange: MarkdownRange;
  descriptionRange: MarkdownRange;
  bodyStart: number;
};
type SkillMarkdownError = { error: string };

function inspectSkillMarkdown(content: string, slug?: string): SkillMarkdownInspection | SkillMarkdownError {
  if (content.length > SKILL_MAX_BYTES || measure.encode(content).byteLength > SKILL_MAX_BYTES) {
    return { error: "SKILL.md must be at most 256 KiB." };
  }
  if ((slug !== undefined && !SkillSlugSchema.safeParse(slug).success) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\uD800-\uDFFF]|\r(?!\n)/u.test(content)) {
    return { error: "SKILL.md has an invalid slug or characters." };
  }
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(content);
  if (!match || match.index !== 0) return { error: "SKILL.md requires YAML frontmatter." };
  if (shellInterpolation.test(content.slice(match[0].length))) {
    return { error: "Shell interpolation is forbidden in skills." };
  }
  const headerStart = content.indexOf("\n") + 1;
  const header = [...match[1]!.matchAll(/(.*?)\r?\n/g)];
  const lines = header.map((line) => line[1]!);
  const offset = (index: number) => headerStart + (header[index]?.index ?? match[1]!.length);
  const seen = new Set<string>();
  const fields = new Map<string, string>();
  let allowedTools: MarkdownRange | undefined;
  let nameRange: MarkdownRange | undefined;
  let descriptionRange: MarkdownRange | undefined;
  for (let index = 0; index < lines.length;) {
    const start = index;
    const line = lines[index++]!;
    if (blankOrComment.test(line)) continue;
    const field = mappingField.exec(line);
    if (!field) return { error: "Invalid SKILL.md frontmatter field." };
    const rawKey = field[1]!.trimEnd();
    const key = mappingKey(rawKey);
    if (!key || !standardFields.has(key)) return { error: `Unsupported frontmatter key: ${key ?? rawKey}.` };
    if (seen.has(key)) return { error: `Duplicate frontmatter key: ${key}.` };
    seen.add(key);
    const raw = (field[2] ?? "").trimEnd();
    if (key === "allowed-tools") {
      // Discard the entire field, including YAML's indentless sequence form.
      index = indentedEnd(lines, index, 0);
      if (!raw || raw.startsWith("#")) {
        while (/^-(?:[ \t]|$)/.test(lines[index] ?? "")) index = indentedEnd(lines, index + 1, 0);
      }
      allowedTools = { start: offset(start), end: offset(index) };
      continue;
    }
    if (key === "metadata") {
      while (index < lines.length && (blankOrComment.test(lines[index]!) || lines[index]!.startsWith(" "))) index++;
      if (!validMetadata(raw, lines.slice(start + 1, index))) {
        return { error: "Frontmatter metadata must be a mapping of at most 32 unique string keys (64 characters) to string values (1024 characters)." };
      }
      continue;
    }
    const block = key !== "name" && blockHeader.test(raw);
    if (block) index = indentedEnd(lines, index, 0);
    const extra = key === "license" || key === "compatibility";
    const value = block ? stringValue(raw, lines.slice(start + 1, index)) : extra ? strictScalar(raw) : scalar(raw);
    if (extra && !standardString(value, 500)) return { error: `Frontmatter ${key} must be a YAML string of at most 500 characters.` };
    if (value === undefined) return { error: `Frontmatter ${key} must be a YAML string.` };
    fields.set(key, value);
    if (key === "name") nameRange = { start: offset(start), end: offset(index) };
    if (key === "description") descriptionRange = { start: offset(start), end: offset(index) };
  }
  const name = fields.get("name");
  const detail = fields.get("description");
  if (!name || !SkillSlugSchema.safeParse(name).success || (slug !== undefined && name !== slug)) return { error: "Frontmatter name must equal the skill slug." };
  if (!detail?.trim() || !description.safeParse(detail).success || /[\u0000\uD800-\uDFFF]/u.test(detail)) {
    return { error: "Frontmatter description must contain 1–1024 characters." };
  }
  return { name, description: detail, allowedTools, nameRange: nameRange!, descriptionRange: descriptionRange!, bodyStart: match[0].length };
}

export function parseSkillMarkdown(content: string, slug?: string): SkillMarkdownMetadata | SkillMarkdownError {
  const result = inspectSkillMarkdown(content, slug);
  if ("error" in result) return result;
  return { name: result.name, description: result.description };
}

/** Validate input and keep the original bytes outside the removed tool declaration. */
export function prepareSkillMarkdown(content: string, slug?: string): (SkillMarkdownMetadata & { content: string; warnings: string[] }) | SkillMarkdownError {
  const result = inspectSkillMarkdown(content, slug);
  if ("error" in result) return result;
  const { name, description, allowedTools } = result;
  if (!allowedTools) return { name, description, content, warnings: [] };
  return {
    name, description,
    content: content.slice(0, allowedTools.start) + content.slice(allowedTools.end),
    warnings: [allowedToolsWarning],
  };
}

export function renameSkillMarkdown(content: string, slug: string): { content: string } | SkillMarkdownError {
  const result = inspectSkillMarkdown(content);
  if ("error" in result) return result;
  if (!SkillSlugSchema.safeParse(slug).success) return { error: "Invalid skill slug." };
  const { start, end } = result.nameRange;
  const newline = content[end - 2] === "\r" ? "\r\n" : "\n";
  const raw = mappingField.exec(content.slice(start, end))?.[2] ?? "";
  const quote = raw.startsWith('"') ? '"' : raw.startsWith("'") ? "'" : "";
  return { content: content.slice(0, start) + `name: ${quote}${slug}${quote}${newline}` + content.slice(end) };
}

export function editSkillMarkdown(content: string, edits: { description?: string; body?: string }): { content: string } | SkillMarkdownError {
  if (edits.description === undefined && edits.body === undefined) return { content };
  const result = inspectSkillMarkdown(content);
  if ("error" in result) return result;
  const { descriptionRange, bodyStart } = result;
  const lineEnd = content.indexOf("\n", descriptionRange.start);
  const newline = content[lineEnd - 1] === "\r" ? "\r\n" : "\n";
  const header = edits.description === undefined ? content.slice(0, bodyStart)
    : content.slice(0, descriptionRange.start) + `description: ${JSON.stringify(edits.description)}${newline}` + content.slice(descriptionRange.end, bodyStart);
  const body = edits.body ?? content.slice(bodyStart);
  return { content: header + (body && !header.endsWith("\n") ? newline : "") + body };
}

export function skillMarkdownBody(content: string): string {
  return content.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
}

export function formatSkillMarkdown(name: string, description: string, body: string): string {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n${body}`;
}

export const CLAUDE_SKILLS_PATH = "/opt/ownbot/skills/claude";
export const CLAUDE_SKILL_PLUGIN_NAME = "ownbot";
export const NativeSkillSnapshotSchema = z.object({
  digest: SkillDigestSchema,
  skills: z.array(z.object({
    revisionId: revisionFields.revisionId,
    contentDigest: revisionFields.contentDigest,
    slug: SkillSlugSchema,
    content: WriteSkillRevisionSchema.shape.content,
    files: z.record(z.string().max(1024), z.string().max(Math.ceil(SKILL_FILE_MAX_BYTES / 3) * 4)).optional(),
  }).strict()).max(BOT_SKILLS_LIMIT),
}).strict();
export type NativeSkillSnapshot = z.infer<typeof NativeSkillSnapshotSchema>;

