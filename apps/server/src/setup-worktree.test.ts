import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";

const script = fileURLToPath(new URL("../../../packages/dev-tools/setup-worktree.mjs", import.meta.url));
const testDirectory = fileURLToPath(new URL("../production/", import.meta.url));
const fixture = "TOKEN=fake fixture value\nKEEP=multiple lines\n";
let root: string;
let main: string;
let current: string;

beforeEach(() => {
  root = mkdtempSync(join(testDirectory, ".worktree-test-"));
  main = join(root, "primary with spaces");
  current = join(root, "linked checkout");
  mkdirSync(main);
  mkdirSync(current);
  writeFileSync(join(root, "git"), `#!/usr/bin/env bash
set -eu
case "$1" in
  rev-parse) printf '%s\\n' "$TEST_CURRENT" ;;
  worktree) printf 'worktree %s\\0HEAD abcd\\0branch refs/heads/topic\\0\\0worktree %s\\0' "$TEST_MAIN" "$TEST_CURRENT" ;;
  check-ignore) [[ "$PWD" != "$TEST_NOT_IGNORED" ]] ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(notIgnored = "") {
  return spawnSync(process.execPath, [script], {
    cwd: current,
    encoding: "utf8",
    env: { PATH: `${root}:${process.env.PATH}`, TEST_MAIN: main, TEST_CURRENT: current, TEST_NOT_IGNORED: notIgnored },
  });
}

test("copies bytes to an ignored linked worktree with mode 0600 and reports no contents", () => {
  writeFileSync(join(main, ".env"), fixture);
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("Copied the main checkout's .env to this worktree.\n");
  expect(readFileSync(join(current, ".env"), "utf8")).toBe(fixture);
  expect(lstatSync(join(current, ".env")).mode & 0o777).toBe(0o600);
  expect(readdirSync(current)).toEqual([".env"]);
});

test("preserves a worktree's existing regular file", () => {
  writeFileSync(join(main, ".env"), fixture);
  writeFileSync(join(current, ".env"), "existing fixture");
  expect(run().status).toBe(0);
  expect(readFileSync(join(current, ".env"), "utf8")).toBe("existing fixture");
});

test.each(["source", "destination"])("rejects a symlink at the %s", (location) => {
  const envPath = join(location === "source" ? main : current, ".env");
  symlinkSync(join(root, "missing"), envPath);
  if (location === "destination") writeFileSync(join(main, ".env"), fixture);
  const result = run();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("cannot be a symlink");
  expect(result.stderr).not.toContain("fake fixture value");
  expect(lstatSync(envPath).isSymbolicLink()).toBe(true);
});

test.each(["source", "destination"])("refuses to copy when the %s is not ignored by Git", (location) => {
  writeFileSync(join(main, ".env"), fixture);
  const result = run(location === "source" ? main : current);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("ignored by Git");
  expect(readdirSync(current)).toEqual([]);
});

test("leaves the worktree alone when the main checkout has no settings", () => {
  expect(run().status).toBe(0);
  expect(readdirSync(current)).toEqual([]);
});
