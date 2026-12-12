import { createHash } from "node:crypto";
import { z } from "zod";
import { GithubCommitSchema, SKILL_FILE_MAX_BYTES, SKILL_MAX_BYTES, SKILL_PACKAGE_MAX_BYTES, SKILL_PACKAGE_MAX_FILES, isSkillPath } from "@ownbot/contracts";
import { prepareSkillPackage, readSkillBytes } from "../../../../packages/contracts/src/skills.node.ts";

const API = "https://api.github.com";
const GithubHostnames = new Set(["api.github.com", "codeload.github.com"]);
const MAX_GITHUB_JSON = 8 * 1024 * 1024;
const commitSchema = z.object({ sha: GithubCommitSchema, commit: z.object({ tree: z.object({ sha: GithubCommitSchema }) }) });
const treeSchema = z.object({ truncated: z.literal(false), tree: z.array(z.object({
  path: z.string(), mode: z.string(), type: z.string(), sha: GithubCommitSchema, size: z.number().int().nonnegative().optional(),
})) });

export function parseSkillGithubUrl(input: string) {
  const url = input.trim();
  const match = /^https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38})\/([a-z\d_.-]{1,100})(?:\/tree\/([^?#]+?))?\/?$/i.exec(url);
  if (!match || url.length > 2048 || match[2] === "." || match[2] === "..") throw new Error("Enter an HTTPS GitHub repository or tree URL.");
  const parts = match[3]?.split("/").map((part) => decodeURIComponent(part)) ?? [];
  if (parts.length > 64 || parts.flatMap((part) => part.split("/")).some((part) => !part || part === "." || part === ".." || /[\\\p{Cc}]/u.test(part))) {
    throw new Error("Invalid GitHub ref or directory path.");
  }
  return { url, owner: match[1]!, repo: match[2]!.replace(/\.git$/i, ""), parts };
}

export function skillGithubRedirect(current: URL, location: string): URL {
  const next = new URL(location, current);
  if (next.protocol !== "https:" || !GithubHostnames.has(next.hostname) || next.username || next.password || next.port || next.hash) {
    throw new Error("GitHub redirected to an unsupported destination.");
  }
  return next;
}

export function createGithubSkillImporter(fetchImpl: typeof fetch, token?: string) {
  return async (input: { url: string; path?: string; commit?: string }) => {
    const { url, owner, repo, parts } = parseSkillGithubUrl(input.url);
    if (!repo) throw new Error("Enter a GitHub repository URL.");
    const base = `${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const signal = AbortSignal.timeout(20_000);
    async function get(target: string, accept = "application/vnd.github+json") {
      let address = skillGithubRedirect(new URL(API), target);
      for (let hop = 0; hop < 4; hop++) {
        const headers = { accept, "user-agent": "OwnBot", ...(token && address.hostname === "api.github.com" ? { authorization: `Bearer ${token}` } : {}) };
        let response: Response;
        try {
          response = await fetchImpl(address, { headers, signal, redirect: "manual" });
        } catch {
          throw new Error("GitHub could not be reached within the import time limit.");
        }
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await response.body?.cancel();
          const location = response.headers.get("location");
          if (!location) break;
          address = skillGithubRedirect(address, location);
          continue;
        }
        if (response.ok) return response;
        await response.body?.cancel();
        if (response.status === 404 || response.status === 422) return undefined;
        throw new Error("GitHub refused the import request. Check access and try again.");
      }
      throw new Error("GitHub returned too many redirects.");
    }
    async function bytes(response: Response, max: number) {
      const length = response.headers.get("content-length");
      // Fetch decompresses encoded responses. In that case the header counts wire bytes.
      const declared = length !== null && !response.headers.get("content-encoding") ? Number(length) : undefined;
      return readSkillBytes(response.body, max, declared);
    }
    async function json(target: string) {
      const response = await get(target);
      if (!response) return undefined;
      const body: unknown = JSON.parse((await bytes(response, MAX_GITHUB_JSON)).toString("utf8"));
      return body;
    }

    const repository = z.object({ private: z.literal(false), default_branch: z.string().min(1) }).safeParse(await json(base));
    if (!repository.success) throw new Error("GitHub skill imports require a public repository.");
    const defaultBranch = repository.data.default_branch;

    async function findTree(initial: string, path: string) {
      let tree = initial;
      for (const component of path ? path.split("/") : []) {
        const directory = treeSchema.parse(await json(`${base}/git/trees/${tree}`)).tree.find((entry) => entry.path === component && entry.type === "tree" && entry.mode === "040000");
        if (!directory) return undefined;
        tree = directory.sha;
      }
      return tree;
    }

    async function resolve() {
      if (input.commit) {
        const commit = commitSchema.parse(await json(`${base}/commits/${GithubCommitSchema.parse(input.commit)}`));
        if (commit.sha !== input.commit) throw new Error("GitHub returned a different commit.");
        return { commit, root: input.path ?? "", rootTree: commit.commit.tree.sha, resolvedDirectory: false };
      }
      if (!parts.length) {
        const commit = commitSchema.parse(await json(`${base}/commits/${encodeURIComponent(defaultBranch)}`));
        return { commit, root: "", rootTree: commit.commit.tree.sha, resolvedDirectory: true };
      }
      // An encoded slash stays in one component. For plain slashes, check each candidate ref and directory together.
      for (let split = 1; split <= parts.length; split++) {
        const root = parts.slice(split).join("/");
        const ref = parts.slice(0, split).join("/");
        if ((root && !isSkillPath(root)) || /[\s~^:?*\[]/.test(ref)) continue;
        const body = await json(`${base}/commits/${encodeURIComponent(ref)}`);
        if (!body) continue;
        const commit = commitSchema.parse(body);
        const rootTree = await findTree(commit.commit.tree.sha, root);
        if (rootTree) return { commit, root, rootTree, resolvedDirectory: true };
      }
      throw new Error("GitHub could not resolve the requested ref and directory.");
    }

    const { commit, root, rootTree, resolvedDirectory } = await resolve();
    const path = input.path ?? root;
    if ((root && path !== root && !path.startsWith(`${root}/`)) || (path && !isSkillPath(path))) throw new Error("Invalid GitHub skill directory.");
    const relativePath = resolvedDirectory && root ? path.slice(root.length).replace(/^\//, "") : path;
    const tree = await findTree(rootTree, relativePath);
    if (!tree) throw new Error("The skill directory does not exist at this commit.");
    const { tree: entries } = treeSchema.parse(await json(`${base}/git/trees/${tree}?recursive=1`));
    const dirs = entries.filter((entry) => (entry.path === "SKILL.md" || entry.path.endsWith("/SKILL.md")) && isSkillPath(entry.path) &&
      entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755"))
      .map((entry) => entry.path === "SKILL.md" ? "" : entry.path.slice(0, -"/SKILL.md".length)).sort();
    if (!dirs.length || (input.path !== undefined && dirs[0] !== "")) throw new Error("This directory does not contain the selected SKILL.md.");
    if (input.path === undefined && dirs.length > 1) {
      return { kind: "choices" as const, commit: commit.sha, paths: dirs.slice(0, 100).map((dir) => [path, dir].filter(Boolean).join("/")) };
    }
    const picked = dirs[0]!;
    const prefix = picked ? `${picked}/` : "";
    const nested = dirs.filter((dir) => dir !== picked && dir.startsWith(prefix));
    const selected = entries.filter(({ path }) => path.startsWith(prefix) && !nested.some((dir) => path === dir || path.startsWith(`${dir}/`)));
    const files: Array<{ path: string; sha: string; size: number }> = [];
    let total = 0;
    for (const entry of selected) {
      const relative = entry.path.slice(prefix.length);
      if (!isSkillPath(relative)) throw new Error("The GitHub directory contains an unsafe file path.");
      if (entry.type === "tree" && entry.mode === "040000") continue;
      if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode) || entry.size === undefined) {
        throw new Error("The GitHub directory contains a symlink or special file.");
      }
      total += entry.size;
      if (entry.size > (relative === "SKILL.md" ? SKILL_MAX_BYTES : SKILL_FILE_MAX_BYTES) || total > SKILL_PACKAGE_MAX_BYTES || files.length >= SKILL_PACKAGE_MAX_FILES) {
        throw new Error("The GitHub skill exceeds the file count or size limit.");
      }
      files.push({ path: relative, sha: entry.sha, size: entry.size });
    }
    const downloaded = new Map<string, Uint8Array>();
    const skillPath = [path, picked].filter(Boolean).join("/");
    for (let index = 0; index < files.length; index += 8) {
      await Promise.all(files.slice(index, index + 8).map(async (file) => {
        const location = [skillPath, file.path].filter(Boolean).join("/").split("/").map(encodeURIComponent).join("/");
        const response = await get(`${base}/contents/${location}?ref=${commit.sha}`, "application/vnd.github.raw+json");
        if (!response) throw new Error("A file is missing from the selected GitHub commit.");
        const data = await bytes(response, file.size);
        const blob = createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
        if (data.length !== file.size || blob !== file.sha || downloaded.has(file.path)) throw new Error("GitHub returned invalid skill file data.");
        downloaded.set(file.path, data);
      }));
    }
    return { kind: "package" as const, ...prepareSkillPackage(downloaded), github: { url, commit: commit.sha, path: skillPath } };
  };
}
