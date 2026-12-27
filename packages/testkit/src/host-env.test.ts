import { execSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const entryPoints = [
  { dir: "apps/server", stub: "src/index.ts", scripts: ["dev"] },
  { dir: "apps/worker", stub: "src/index.ts", scripts: ["dev"] },
  { dir: "packages/db", stub: "node_modules/drizzle-kit/bin.cjs", scripts: ["db:generate", "db:migrate"] },
];
const stub = `process.stdout.write(JSON.stringify([
  process.env.PORT, process.env.DATABASE_URL, process.env.HOST_ENV_TEST_LEGACY_ONLY,
]));`;

test.each([
  { name: "uses the root file without merging the legacy file", rootEnv: 'export PORT="31987"\nDATABASE_URL=root', expected: ["31987", "root", null] },
  { name: "uses the legacy file when the root file is absent", expected: ["31986", "legacy", "legacy-only"] },
  { name: "preserves shell values, including empty ones", rootEnv: "PORT=31987\nDATABASE_URL=root", shellEnv: { PORT: "", DATABASE_URL: "shell" }, expected: ["", "shell", null] },
  { name: "runs with shell values alone when neither file exists", legacyAbsent: true, shellEnv: { PORT: "31988", DATABASE_URL: "shell" }, expected: ["31988", "shell", null] },
])("$name", ({ rootEnv, legacyAbsent, shellEnv, expected }) => {
  const fixture = mkdtempSync(join(repoRoot, "packages/testkit/.host-env-test-"));
  try {
    const devTools = join(fixture, "packages/dev-tools");
    mkdirSync(devTools, { recursive: true });
    for (const file of ["host-env.ts", "load-host-env.ts", "model-gateway-docker.ts"]) {
      copyFileSync(join(repoRoot, "packages/dev-tools", file), join(devTools, file));
    }
    mkdirSync(join(fixture, "apps/server"), { recursive: true });
    if (rootEnv !== undefined) writeFileSync(join(fixture, ".env"), rootEnv);
    if (!legacyAbsent) {
      writeFileSync(join(fixture, "apps/server/.env"), "PORT=31986\nDATABASE_URL=legacy\nHOST_ENV_TEST_LEGACY_ONLY=legacy-only\n");
    }

    for (const entry of entryPoints) {
      const cwd = join(fixture, entry.dir);
      const stubPath = join(cwd, entry.stub);
      mkdirSync(dirname(stubPath), { recursive: true });
      writeFileSync(stubPath, stub);
      const manifest = JSON.parse(readFileSync(join(repoRoot, entry.dir, "package.json"), "utf8"));
      for (const script of entry.scripts) {
        const output = execSync(manifest.scripts[script], {
          cwd,
          encoding: "utf8",
          env: { PATH: dirname(process.execPath), ...shellEnv },
        });
        expect(JSON.parse(output), `${entry.dir} ${script}`).toEqual(expected);
      }
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
