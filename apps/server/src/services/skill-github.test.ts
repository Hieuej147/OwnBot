import { expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { formatSkillMarkdown } from "@ownbot/contracts";
import { createGithubSkillImporter, parseSkillGithubUrl, skillGithubRedirect } from "./skill-github.ts";

const commit = "1".repeat(40);
const tree = "2".repeat(40);
const samples = "3".repeat(40);
const drafts = "5".repeat(40);
const stored = formatSkillMarkdown("drafts", "Draft a report.", "Include evidence.").replace("description:", "license: MIT\ndescription:");
const markdown = stored.replace("license:", "allowed-tools: Bash Read\nlicense:");
const guide = "New entries go here.";
const subtree = (path: string, sha: string) => ({ path, mode: "040000", type: "tree", sha });
const blob = (path: string, data: string) => {
  const size = Buffer.byteLength(data);
  return { path, mode: "100644", type: "blob", sha: createHash("sha1").update(`blob ${size}\0`).update(data).digest("hex"), size };
};

test("parses repository and tree GitHub URLs and refuses lookalike or traversing URLs", () => {
  expect(parseSkillGithubUrl("https://github.com/owner/repo/")).toMatchObject({ owner: "owner", repo: "repo", parts: [] });
  expect(parseSkillGithubUrl("https://github.com/owner/repo/tree/main/skills/draft").parts).toEqual(["main", "skills", "draft"]);
  for (const url of ["http://github.com/owner/repo", "https://github.com.other.test/owner/repo", "https://github.com@other.test/owner/repo", "https://github.com/owner/repo/tree/main/%2e%2e/elsewhere"]) {
    expect(() => parseSkillGithubUrl(url)).toThrow();
  }
});

test("follows only HTTPS redirects to GitHub API and codeload origins", () => {
  const api = new URL("https://api.github.com/repos/owner/repo");
  expect(skillGithubRedirect(api, "/next").host).toBe("api.github.com");
  expect(skillGithubRedirect(api, "https://codeload.github.com/owner/repo/zip/main").host).toBe("codeload.github.com");
  for (const location of ["http://api.github.com/next", "//raw.githubusercontent.com/file", "//localhost/file", "https://api.github.com:8443/next", "https://user@api.github.com/next"]) {
    expect(() => skillGithubRedirect(api, location)).toThrow();
  }
});

test("imports the selected GitHub skill, removing allowed-tools with a warning and keeping its license", async () => {
  const calls = vi.fn(async (address: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(address));
    const key = url.pathname.replace("/repos/owner/repo", "") + url.search;
    if (url.hostname === "codeload.github.com") {
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      return new Response(guide);
    }
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-token");
    const listing = (entries: unknown[]) => Response.json({ truncated: false, tree: entries });
    if (key === "") return Response.json({ private: false, default_branch: "main" });
    if (key === "/commits/main" || key === `/commits/${commit}`) return Response.json({ sha: commit, commit: { tree: { sha: tree } } });
    if (key === `/git/trees/${tree}`) return listing([subtree("samples", samples)]);
    if (key === `/git/trees/${samples}`) return listing([subtree("drafts", drafts)]);
    if (key === `/git/trees/${samples}?recursive=1`) return listing([blob("drafts/SKILL.md", markdown), blob("other/SKILL.md", markdown)]);
    if (key === `/git/trees/${drafts}?recursive=1`) return listing([blob("SKILL.md", markdown), blob("notes.txt", guide)]);
    if (key === `/contents/samples/drafts/SKILL.md?ref=${commit}`) return new Response(markdown);
    if (key === `/contents/samples/drafts/notes.txt?ref=${commit}`) return Response.redirect("https://codeload.github.com/fixture", 302);
    throw new Error(`Unexpected mock URL ${url}`);
  });
  const inspect = createGithubSkillImporter(calls, "fixture-token");
  const url = "https://github.com/owner/repo/tree/main/samples";
  await expect(inspect({ url })).resolves.toEqual({ kind: "choices", paths: ["samples/drafts", "samples/other"], commit });
  expect(calls.mock.calls.some(([address]) => String(address).includes("/contents/"))).toBe(false);
  calls.mockClear();
  await expect(inspect({ url, commit, path: "samples/drafts" })).resolves.toMatchObject({
    kind: "package", content: stored, warnings: ["allowed-tools was removed: OwnBot Approvals decide tool access."],
    files: { "notes.txt": Buffer.from(guide).toString("base64") }, github: { url, commit, path: "samples/drafts" },
  });
  expect(calls.mock.calls.some(([address]) => String(address).endsWith(`/commits/${commit}`))).toBe(true);
});
