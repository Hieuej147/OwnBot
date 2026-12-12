import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

/**
 * Architecture test: an ActionPermit has no runtime brand, so the only way to produce one is a
 * type assertion. Production code may assert it only in packages/runner/src/gateway/ (where govern()
 * mints it after the audit row is committed). Test files are not production code and may forge one
 * to check that redeem() refuses it.
 */

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
// Only the packages' src: other tests make and remove work folders inside a package while this scans.
const SOURCE_ROOTS = ["apps/server/src", "apps/web/src",
  ...readdirSync(join(repoRoot, "packages")).map((name) => join("packages", name, "src")).filter((dir) => existsSync(join(repoRoot, dir)))];
const GATEWAY_DIR = join("packages", "runner", "src", "gateway") + sep;
const MINT = /\bas\s+(?:unknown\s+as\s+)?ActionPermit\b|<ActionPermit>/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !path.includes(`${sep}node_modules${sep}`) && path.includes(`${sep}src${sep}`));
}

describe("ActionPermit boundary", () => {
  const files = SOURCE_ROOTS.flatMap((root) => sourceFiles(join(repoRoot, root))).map((path) => ({
    path: relative(repoRoot, path),
    text: readFileSync(path, "utf8"),
  }));

  test("only packages/runner/src/gateway/ mints an ActionPermit", () => {
    const minting = files.filter((file) => MINT.test(file.text)).map((file) => file.path);
    expect(minting.length).toBeGreaterThan(0);
    expect(minting.filter((path) => !path.startsWith(GATEWAY_DIR))).toEqual([]);
  });

  test("the scan sees the gateway and the packages (it is not looking at nothing)", () => {
    const paths = files.map((file) => file.path);
    expect(paths).toContain(join("packages", "runner", "src", "gateway", "gateway.ts"));
    expect(paths).toContain(join("packages", "adapter-kit", "src", "interfaces.ts"));
    expect(paths.some((path) => path.startsWith(join("apps", "web", "src")))).toBe(true);
  });
});
