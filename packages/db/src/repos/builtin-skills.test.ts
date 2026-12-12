import { readFileSync, readdirSync } from "node:fs";
import { expect, test } from "vitest";
import { parseSkillMarkdown } from "@ownbot/contracts";
import { skillContentDigest, validateSkillFiles, verifySkillPackage } from "../../../contracts/src/skills.node.ts";
import { builtinSkill, builtinSkills, isBuiltinSlug } from "./builtin-skills.ts";

test("built-in skills have distinct reserved slugs, valid Markdown and content-addressed revisions", () => {
  expect(builtinSkills).toHaveLength(96);
  expect(new Set(builtinSkills.map(({ slug }) => slug)).size).toBe(builtinSkills.length);
  for (const skill of builtinSkills) {
    expect(skill).toMatchObject({ id: `builtin:${skill.slug}`, readOnly: true, latestRevisionId: skill.revision.revisionId });
    for (const revision of skill.revisions) {
      const metadata = { name: skill.name, description: skill.description };
      expect(parseSkillMarkdown(revision.content, skill.slug)).toEqual(metadata);
      expect(validateSkillFiles(revision.content, revision.files)).toBeUndefined();
      expect(revision.revisionId).toBe(skillContentDigest(revision.content, revision.files));
      expect(verifySkillPackage({ slug: skill.slug, ...revision })).toEqual(metadata);
      expect(revision.content).not.toMatch(/openbot/i);
      for (const [path, encoded] of Object.entries(revision.files)) {
        if (!/^(?:license|apache-2\.0|notice)(?:\.|$)/i.test(path)) {
          expect(Buffer.from(encoded, "base64").toString("utf8")).not.toMatch(/openbot/i);
        }
      }
    }
    expect(builtinSkill(skill.id)).toBe(skill);
    expect(isBuiltinSlug(skill.slug)).toBe(true);
  }
  expect(builtinSkill("builtin:unknown")).toBeUndefined();
  expect(isBuiltinSlug("weekly-report-copy")).toBe(false);
});

test("all third-party entries have a shipped license and notice", () => {
  const vendors = [
    { source: "pstack", count: 52, license: "LICENSE", attribution: "Lauren Tan" },
    { source: "openai", count: 2, license: "APACHE-2.0.txt", attribution: "49f948faa9258a0c61caceaf225e179651397431" },
    { source: "anthropic", count: 3, license: "APACHE-2.0.txt", attribution: "3b3fad96af16a10759d930941b4520ba0c40edae" },
  ] as const;
  const notice = readFileSync(new URL("../../../../THIRD_PARTY_NOTICES", import.meta.url), "utf8");
  expect(builtinSkills.filter(({ catalog }) => catalog.source === "ownbot")).toHaveLength(39);
  for (const { source, count, license, attribution } of vendors) {
    const directory = new URL(`../../builtin-catalog/third-party/${source}/`, import.meta.url);
    const licenseText = readFileSync(new URL(license, directory), "utf8");
    const noticeText = readFileSync(new URL("NOTICE.md", directory), "utf8");
    const entries = builtinSkills.filter(({ catalog }) => catalog.source === source);
    expect(entries).toHaveLength(count);
    expect(readdirSync(new URL("skills/", directory)).sort()).toEqual(entries.map(({ slug }) => source === "pstack" ? slug.slice("pstack-".length) : slug).sort());
    expect(notice).toContain(attribution);
    expect(noticeText).toContain(attribution);
    expect(licenseText).toContain(source === "pstack" ? "MIT License" : "Apache License");
    for (const { slug, revision: { files } } of entries) {
      if (source !== "pstack") expect(noticeText).toContain(`\`${slug}\``);
      expect(Buffer.from(files[license]!, "base64").toString("utf8")).toBe(licenseText);
      expect(Buffer.from(files["NOTICE.md"]!, "base64").toString("utf8")).toBe(noticeText);
    }
  }
});

test("pstack reference and script files are served with the original bytes", () => {
  const root = new URL("../../builtin-catalog/third-party/pstack/skills/poteto-mode/", import.meta.url);
  const files = builtinSkill("builtin:pstack-poteto-mode")!.revision.files;
  for (const path of ["playbooks/feature.md", "scripts/check-plan.mjs"]) {
    expect(Buffer.from(files[path]!, "base64")).toEqual(readFileSync(new URL(path, root)));
  }
});
