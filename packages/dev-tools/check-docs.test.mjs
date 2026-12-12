import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { checkDocs } from "./check-docs.mjs";

let directory;

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "ownbot-check-docs-")); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

function check(tree, tracked = Object.keys(tree)) {
  for (const [path, contents] of Object.entries(tree)) {
    const file = join(directory, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }
  return checkDocs(directory, Object.keys(tree), tracked);
}

test("accepts local paths, anchors, shims, and real pnpm scripts", () => {
  expect(check({
    "package.json": '{"scripts":{"check:docs":"node check-docs.mjs"}}',
    "packages/db/package.json": '{"name":"@ownbot/db","scripts":{"db:generate":"drizzle-kit generate"}}',
    "apps/server/package.json": '{"name":"@ownbot/server","scripts":{"dev":"tsx index.ts"}}',
    "apps/web/package.json": '{"name":"@ownbot/web","scripts":{"dev":"vite"}}',
    "CLAUDE.md": "@AGENTS.md\n",
    "AGENTS.md": "Read [`Guide`](docs/Dev%20Guide.md#test-databases). Run `pnpm check:docs`.",
    "docs/Dev Guide.md": [
      "## Test databases",
      "[root][root] and [external](https://example.com).",
      "[root]: ../AGENTS.md",
      "```sh",
      "pnpm --filter @ownbot/db run db:generate",
      "pnpm --parallel --filter @ownbot/server --filter @ownbot/web run dev",
      "pnpm install --ignore-scripts",
      "# [example](not-a-link.md)",
      "```",
      "The literal syntax is `[example](not-a-link.md)`.",
    ].join("\n"),
  })).toEqual([]);
});

test("reports broken links, invalid or orphaned shims, and missing scripts", () => {
  expect(check({
    "package.json": '{"scripts":{}}',
    "packages/db/package.json": '{"name":"@ownbot/db","scripts":{}}',
    "CLAUDE.md": "@AGENTS.md\nextra text\n",
    "apps/web/CLAUDE.md": "@AGENTS.md\n",
    "AGENTS.md": "[Missing](absent.md) [Fragment](#absent) `pnpm check:docs`\n",
    "docs/development.md": "```sh\npnpm --filter @ownbot/db db:generate\n```\n",
  })).toEqual([
    "CLAUDE.md: use the one-line @AGENTS.md import",
    "apps/web/CLAUDE.md: missing adjacent AGENTS.md",
    "AGENTS.md:1: missing local link target absent.md",
    "AGENTS.md:1: missing heading #absent",
    "AGENTS.md:1: missing pnpm script check:docs in the root package",
    "docs/development.md:2: missing pnpm script db:generate in @ownbot/db",
  ]);
});

test("skips links inside vendored third-party files", () => {
  expect(check({
    "package.json": '{"scripts":{}}',
    "packages/db/builtin-catalog/third-party/pkg/SKILL.md": "[Upstream](../../docs/absent.md)\n",
  })).toEqual([]);
});

test("reports private references in tracked source with line numbers", () => {
  // Build the paths from segments so the checker can also scan this test file.
  const privateNote = ["knowledge", "01.md"].join("/");
  const privateDocs = ["roadmap", "architecture", "production", "production-deploy"].map((name) =>
    ["docs", `${name}.md`].join("/"));
  const localPaths = [["", "mnt", "disk", "project"], ["", "home", "developer", "project"]].map((parts) => parts.join("/"));
  const sources = ["file.ts", "file.tsx", "file.mjs", "file.js", "file.py", "file.sh", "file.sql",
    "file.yml", "file.yaml", "file.toml", "file.css", "file.html", "infra/Dockerfile"];
  const tree = Object.fromEntries(sources.map((file) => [file, `Public line\n${privateNote}\n`]));
  tree["mixed.ts"] = [...privateDocs.map((path) => `// See ../${path}.`), `const path = "${localPaths[0]}";`,
    `// file://${localPaths[1]}`].join("\n");
  expect(check(tree)).toEqual([
    ...sources.map((file) => `${file}:2: private reference in tracked source`),
    ...Array.from({ length: 6 }, (_, index) => `mixed.ts:${index + 1}: private reference in tracked source`),
  ]);
});

test("ignores vendored and untracked source, public docs, and URL paths", () => {
  const privateNote = ["knowledge", "01.md"].join("/");
  const localPath = ["home", "developer"].join("/");
  expect(check({
    "public.ts": `// docs/overview.md, docs/production-guide.mdx, https://example.com/${localPath}\n` +
      `// https://[::1]/${localPath} and ./${localPath}\n`,
    "third-party/index.ts": privateNote,
    "packages/example/third-party/index.js": privateNote,
    "notes.txt": privateNote,
    "draft.py": privateNote,
  }, ["public.ts", "third-party/index.ts", "packages/example/third-party/index.js", "notes.txt"])).toEqual([]);
});
