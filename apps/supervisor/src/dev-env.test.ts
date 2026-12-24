import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const probe = "process.stdout.write(JSON.stringify([process.env.SUPERVISOR_PORT, process.env.SUPERVISOR_IMAGE, process.env.BETTER_AUTH_SECRET, process.env.SANDBOX_SCREEN_KEY, process.env.SANDBOX_SHELL_ISOLATION]));";

function withEnvFixture(rootEnv: string | undefined, supervisorEnv: string | undefined, run: (checkout: string, supervisor: string) => void) {
  const fixture = mkdtempSync(join(root, "apps/supervisor/.dev-env-test-"));
  try {
    const supervisor = join(fixture, "apps/supervisor");
    mkdirSync(join(supervisor, "src"), { recursive: true });
    mkdirSync(join(fixture, "packages"));
    cpSync(join(root, "packages/dev-tools"), join(fixture, "packages/dev-tools"), { recursive: true });
    copyFileSync(join(root, "apps/supervisor/package.json"), join(supervisor, "package.json"));
    writeFileSync(join(supervisor, "src/main.ts"), probe);
    if (rootEnv !== undefined) writeFileSync(join(fixture, ".env"), rootEnv);
    if (supervisorEnv !== undefined) writeFileSync(join(supervisor, ".env"), supervisorEnv);
    run(fixture, supervisor);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

test.each([
  { name: "reads the root file alone", rootEnv: 'export SUPERVISOR_PORT="31987"\nBETTER_AUTH_SECRET=auth-fixture\nSANDBOX_SCREEN_KEY=screen-fixture\nSANDBOX_SHELL_ISOLATION=required', expected: ["31987", null, null, "screen-fixture", "required"] },
  { name: "uses root values and fills missing settings from the legacy file", rootEnv: "SUPERVISOR_PORT=31987", supervisorEnv: "SUPERVISOR_PORT=31986\nSUPERVISOR_IMAGE=legacy", expected: ["31987", "legacy", null, null, null] },
  { name: "prefers shell values to either file", rootEnv: "SUPERVISOR_PORT=31987", supervisorEnv: "SUPERVISOR_PORT=31986", shellPort: "31988", expected: ["31988", null, null, null, null] },
  { name: "still supports the legacy file alone", supervisorEnv: "SUPERVISOR_PORT=31986", expected: ["31986", null, null, null, null] },
  { name: "lets supervisor validate settings when neither file exists", expected: [null, null, null, null, null] },
])("$name", ({ rootEnv, supervisorEnv, shellPort, expected }) => {
  withEnvFixture(rootEnv, supervisorEnv, (_checkout, supervisor) => {
    const env = { PATH: process.env.PATH, ...(shellPort ? { SUPERVISOR_PORT: shellPort } : {}) };
    const output = execFileSync("pnpm", ["--silent", "run", "dev"], { cwd: supervisor, env, encoding: "utf8" });
    expect(JSON.parse(output)).toEqual(expected);
  });
});

test("the API and worker preload reads shared settings without supervisor-only values", () => {
  withEnvFixture("SUPERVISOR_PORT=31987\nSUPERVISOR_IMAGE=private-fixture\nBETTER_AUTH_SECRET=auth-fixture\nSANDBOX_SCREEN_KEY=screen-fixture", undefined, (checkout) => {
    const output = execFileSync(process.execPath, ["--import", join(checkout, "packages/dev-tools/load-host-env.ts"), "-e", probe], {
      cwd: checkout, env: {}, encoding: "utf8",
    });
    expect(JSON.parse(output)).toEqual([null, null, "auth-fixture", "screen-fixture", null]);
  });
});
