import { describe, expect, test } from "vitest";
import { PROVIDER_SKILLS_MODE, ProviderIdSchema } from "./providers.ts";
import { SKILL_FILE_MAX_BYTES, SKILL_MAX_BYTES, editSkillMarkdown, isSkillPath, parseSkillMarkdown, prepareSkillMarkdown } from "./skills.ts";
import { canResumeWithSkills, skillContentDigest, skillsDigest, validateSkillFiles, verifySkillPackage } from "./skills.node.ts";

const sheet = (body = "", description = "Draft release notes.") => `---\nname: release-notes\ndescription: ${description}\n---\n${body}`;
const withFields = (fields: string, body = "", description?: string) => sheet(body, description).replace("description:", `${fields}\ndescription:`);

describe("SKILL.md validation", () => {
  test("reads YAML strings, allows a folded description, and keeps Markdown separate", () => {
    expect(parseSkillMarkdown(sheet("# Release notes", '"Write: clear release notes."'), "release-notes"))
      .toEqual({ name: "release-notes", description: "Write: clear release notes." });
    expect(parseSkillMarkdown(sheet("Details", ">-\n  Draft concise\n  release notes."), "release-notes"))
      .toEqual({ name: "release-notes", description: "Draft concise release notes." });
  });

  test.each([
    withFields("description: { value: x }"),
    sheet().replace("release-notes", "wrong-slug"),
    sheet("", '""'),
    sheet("", "x".repeat(1025)),
    sheet("See !\x60pwd\x60 anywhere in the body."),
    sheet("\x60\x60\x60!\npwd\n\x60\x60\x60"),
  ])("rejects unsafe or invalid frontmatter and interpolation", (markdown) => {
    expect(parseSkillMarkdown(markdown, "release-notes")).toHaveProperty("error");
  });

  test.each([
    "license: Apache-2.0",
    'license: "See: LICENSE"',
    "compatibility: 'This skill needs Python 3.'",
    "compatibility: >-\n  Requires Python\n  and Git.",
    "metadata:\n  author: OwnBot\n  'release:channel': stable\n  version: \"1.0\"\n  notes: |2-\n    A note.",
    "metadata: {}",
  ])("preserves the standard optional field %s", (field) => {
    const content = withFields(field, "Draft.");
    expect(prepareSkillMarkdown(content)).toEqual({ name: "release-notes", description: "Draft release notes.", content, warnings: [] });
  });

  test.each(["license", "compatibility"])("enforces the 500-character string limit for %s", (key) => {
    expect(parseSkillMarkdown(withFields(`${key}: ${"x".repeat(500)}`))).toHaveProperty("name");
    expect(parseSkillMarkdown(withFields(`${key}: ${"x".repeat(501)}`))).toHaveProperty("error", expect.stringContaining(key));
    expect(parseSkillMarkdown(withFields(`${key}: [text]`))).toHaveProperty("error", expect.stringContaining(key));
  });

  test("accepts 32 metadata entries with keys and values at their exact limits", () => {
    const entries = Array.from({ length: 32 }, (_, i) => `  ${`key-${i}`.padEnd(64, "x")}: ${"v".repeat(1024)}`);
    expect(parseSkillMarkdown(withFields(["metadata:", ...entries].join("\n")))).toHaveProperty("name");
    expect(parseSkillMarkdown(withFields(["metadata:", ...entries, "  extra: entry"].join("\n")))).toHaveProperty("error", expect.stringContaining("metadata"));
  });

  test.each([
    "  " + "a".repeat(65) + ": x",
    "  author: " + "v".repeat(1025),
    "  author: x\n  'author': y",
    "  author: true",
    "  1.5: release",
    "  version: 1e2",
    "  date: 2026-11-29",
    "  author: [one, two]",
    "  author:\n    name: x",
    "  author # comment: x",
    "  <<: *defaults",
  ])("rejects metadata outside the flat bounded string map", (entry) => {
    expect(parseSkillMarkdown(withFields(`metadata:\n${entry}`))).toHaveProperty("error", expect.stringContaining("metadata"));
  });

  test.each([
    ["name", "release-notes"], ["description", "text"], ["license", "MIT"], ["compatibility", "text"],
    ["metadata", "{}"], ["allowed-tools", "Bash"],
  ])("rejects duplicate frontmatter key %s", (key, value) => {
    const field = `${key}: ${value}`;
    expect(parseSkillMarkdown(withFields(`${field}\n"${key}": ${value}`))).toHaveProperty("error", `Duplicate frontmatter key: ${key}.`);
  });

  test.each(["hooks", "model", "context", "agent", "user-invocable", "disable-model-invocation", "argument-hint", "<<"])(
    "names the unsupported frontmatter key %s", (key) => {
      expect(parseSkillMarkdown(withFields(`${key}: {}`))).toHaveProperty("error", `Unsupported frontmatter key: ${key}.`);
    },
  );

  test.each(["allowed-tools: Bash Read", '"allowed-tools": [Bash, Read]', "allowed-tools:\n  - Bash\n  - Read", "allowed-tools:\n- Bash\n- Read"])(
    "removes %s while preserving the other frontmatter and Markdown bytes", (field) => {
      const body = "Example body\nallowed-tools: ordinary Markdown.";
      const stored = "\uFEFF" + withFields("license: MIT", body).replaceAll("\n", "\r\n");
      const original = "\uFEFF" + withFields(`license: MIT\n${field}`, body).replaceAll("\n", "\r\n");
      const prepared = prepareSkillMarkdown(original);
      expect(prepared).toMatchObject({
        content: stored, warnings: ["allowed-tools was removed: OwnBot Approvals decide tool access."],
      });
      if ("error" in prepared) throw new Error(prepared.error);
      const revision = { slug: "release-notes", content: prepared.content, contentDigest: skillContentDigest(prepared.content) };
      expect(revision.contentDigest).toBe(skillContentDigest(stored));
      expect(revision.contentDigest).not.toBe(skillContentDigest(original));
      expect(verifySkillPackage(revision)).toHaveProperty("name", "release-notes");
      expect(verifySkillPackage({ ...revision, content: original, contentDigest: skillContentDigest(original) })).toBeUndefined();
    },
  );

  test("still rejects unknown keys and shell interpolation in a skill that declares allowed-tools", () => {
    expect(prepareSkillMarkdown(withFields("allowed-tools: Bash\nhooks: {}"))).toHaveProperty("error", expect.stringContaining("hooks"));
    expect(prepareSkillMarkdown(withFields("allowed-tools: Bash", "Run !\x60pwd\x60."))).toHaveProperty("error", expect.stringContaining("Shell interpolation"));
  });

  test("editing the description and body preserves other frontmatter", () => {
    const content = withFields("license: MIT\nmetadata:\n  author: OwnBot", "", ">-\n  Draft\n  release notes.");
    expect(editSkillMarkdown(content.trimEnd(), { description: "Write a summary.", body: "Start with outcomes." })).toEqual({
      content: withFields("license: MIT\nmetadata:\n  author: OwnBot", "Start with outcomes.").replace("Draft release notes.", '"Write a summary."'),
    });
  });

  test("enforces the exact UTF-8 byte boundary", () => {
    const header = sheet();
    const remaining = SKILL_MAX_BYTES - Buffer.byteLength(header);
    const body = "é".repeat(Math.floor(remaining / 2)) + "a".repeat(remaining % 2);
    expect(parseSkillMarkdown(sheet(body), "release-notes")).toHaveProperty("name");
    expect(parseSkillMarkdown(sheet(body + "a"), "release-notes")).toHaveProperty("error");
  });
});

test("the digest is stable under reordering and changes for new pins or bytes", () => {
  const a = { slug: "a", revisionId: "r1", contentDigest: skillContentDigest("A") };
  const b = { slug: "b", revisionId: "r2", contentDigest: skillContentDigest("B") };
  expect(skillsDigest([a, b])).toBe(skillsDigest([b, a]));
  expect(skillsDigest([a])).not.toBe(skillsDigest([{ ...a, revisionId: "r3" }]));
  expect(skillsDigest([a])).not.toBe(skillsDigest([{ ...a, contentDigest: b.contentDigest }]));
  expect(canResumeWithSkills(undefined, skillsDigest([]))).toBe(true);
  expect(canResumeWithSkills(undefined, skillsDigest([a]))).toBe(false);
});

test.each(["/root/guide.md", "../guide.md", "docs/../guide.md", "docs\\guide.md", "C:/guide.md", "docs/.env", "id_rsa.pub", "credentials-backup", "cert.PEM", "bundle.tgz", "docs//guide.md", "docs/guide.md\u0000"])("rejects unsafe skill path %s", (path) => {
  expect(isSkillPath(path)).toBe(false);
});

test("package validation rejects conflicting paths, renamed archives and oversized files", () => {
  expect(isSkillPath("reference/facts and figures.csv")).toBe(true);
  expect(validateSkillFiles(sheet(), { "reference/facts.csv": "YQ==" })).toBeUndefined();
  expect(validateSkillFiles(sheet(), { Docs: "YQ==", "docs/guide.md": "YQ==" })).toMatch(/Conflicting/);
  expect(validateSkillFiles(sheet(), { "skill.MD": "YQ==" })).toMatch(/Conflicting/);
  expect(validateSkillFiles(sheet(), { "reference/skill.md": "YQ==" })).toMatch(/Nested skill/);
  expect(validateSkillFiles(sheet(), { "data.dat": Buffer.from("504b0304", "hex").toString("base64") })).toMatch(/Nested archives/);
  expect(validateSkillFiles(sheet(), { "one.bin": Buffer.alloc(SKILL_FILE_MAX_BYTES + 1).toString("base64") })).toMatch(/Invalid|exceeds/);
});

test("revision digests cover each path and supporting file's bytes in sorted order", () => {
  const markdown = sheet("Make a short list.");
  const files = { "a.txt": "YQ==", "z.txt": "eg==" };
  expect(skillContentDigest(markdown, files)).toBe(skillContentDigest(markdown, { "z.txt": "eg==", "a.txt": "YQ==" }));
  expect(skillContentDigest(markdown, files)).not.toBe(skillContentDigest(markdown, { ...files, "a.txt": "Yg==" }));
  expect(skillContentDigest(markdown, files)).not.toBe(skillContentDigest(markdown, { "b.txt": "YQ==", "z.txt": "eg==" }));
  expect(skillContentDigest(markdown)).toBe(skillContentDigest(markdown, {}));
});

test("every provider has a skills mode and only Claude and Codex load natively", () => {
  expect(Object.keys(PROVIDER_SKILLS_MODE).sort()).toEqual([...ProviderIdSchema.options].sort());
  expect(PROVIDER_SKILLS_MODE.claude).toBe("plugin");
  expect(PROVIDER_SKILLS_MODE.codex).toBe("workspace");
  for (const provider of ProviderIdSchema.options) {
    if (provider !== "claude" && provider !== "codex") expect(PROVIDER_SKILLS_MODE[provider]).toBe("instructions");
  }
});
