import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

/**
 * Architecture test: a tool runs only through govern(). The
 * modules that define tools (registry.ts, types.ts, define-tool.ts, catalog.ts, builtin/**,
 * connectors/**) are imported by production code only inside tools/; outside it, governed.ts is the
 * only gate. Production code reaches tools/registry.ts only from tools/governed.ts, and only
 * governed.ts makes a GovernedToolSet (a branded type with no runtime value: a type assertion is the
 * only way to get one). Test files are not production code and may import the registry to spy on it.
 */

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
// Only the packages' src: other tests make and remove work folders inside a package while this scans.
const SOURCE_ROOTS = ["apps/server/src", "apps/web/src", "apps/worker/src", "apps/supervisor/src", "apps/agent-computer/src",
  ...readdirSync(join(repoRoot, "packages")).map((name) => join("packages", name, "src")).filter((dir) => existsSync(join(repoRoot, dir)))];
const TOOLS = join("packages", "runner", "src", "tools");
const REGISTRY = join(TOOLS, "registry.ts");
const GOVERNED = join(TOOLS, "governed.ts");
const TOOL_DEFINING_FILES = ["registry.ts", "types.ts", "define-tool.ts", "catalog.ts", "run-context.ts", "visibility.ts"].map((name) => join(TOOLS, name));
const TOOL_DEFINING_DIRS = ["builtin", "connectors"].map((name) => join(TOOLS, name) + sep);
const RUNNER_PACKAGE = "@ownbot/runner/";
const MINT = /\bas\s+(?:unknown\s+as\s+)?GovernedToolSet\b|<GovernedToolSet>/;
const SPECIFIER = /(?:from|import)\s*\(?\s*["']([^"']+)["']/g;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !path.includes(`${sep}node_modules${sep}`) && path.includes(`${sep}src${sep}`));
}

/** The repo-relative files a source file imports, by relative path or by an @ownbot/runner subpath. */
function localImports(path: string, text: string): string[] {
  return [...text.matchAll(SPECIFIER)].flatMap((match) => {
    const specifier = match[1]!;
    if (specifier.startsWith(".")) return [relative(repoRoot, resolve(dirname(join(repoRoot, path)), specifier))];
    if (specifier.startsWith(RUNNER_PACKAGE)) return [join("packages", "runner", "src", specifier.slice(RUNNER_PACKAGE.length))];
    return [];
  });
}

const definesTools = (path: string) => TOOL_DEFINING_FILES.includes(path) || TOOL_DEFINING_DIRS.some((dir) => path.startsWith(dir));

describe("governed tool boundary", () => {
  const files = SOURCE_ROOTS.flatMap((root) => sourceFiles(join(repoRoot, root))).map((path) => ({
    path: relative(repoRoot, path),
    text: readFileSync(path, "utf8"),
  }));

  test("only tools/governed.ts imports tools/registry.ts", () => {
    const importers = files.filter((file) => localImports(file.path, file.text).includes(REGISTRY));
    expect(importers.map((file) => file.path)).toEqual([GOVERNED]);
  });

  test("no production file outside tools/ imports a module that defines tools", () => {
    const outside = files.filter((file) => !file.path.startsWith(TOOLS + sep));
    const offenders = outside.flatMap((file) => localImports(file.path, file.text).filter(definesTools).map((target) => `${file.path} -> ${target}`));
    expect(offenders).toEqual([]);
  });

  test("only tools/governed.ts makes a GovernedToolSet", () => {
    expect(files.filter((file) => MINT.test(file.text)).map((file) => file.path)).toEqual([GOVERNED]);
  });

  test("the scan sees the registry, the tool modules and the packages (it is not looking at nothing)", () => {
    const paths = files.map((file) => file.path);
    expect(paths).toContain(REGISTRY);
    for (const dir of TOOL_DEFINING_DIRS) expect(paths.some((path) => path.startsWith(dir)), dir).toBe(true);
    expect(paths).toContain(join("packages", "adapter-kit", "src", "interfaces.ts"));
    expect(paths.some((path) => path.startsWith(join("apps", "web", "src")))).toBe(true);
    expect(paths.some((path) => path.startsWith(join("apps", "worker", "src")))).toBe(true);
  });
});
