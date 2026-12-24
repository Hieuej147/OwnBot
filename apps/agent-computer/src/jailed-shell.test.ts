import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";

const wrapper = readFileSync(new URL("../jailed-shell", import.meta.url), "utf8");

function runWrapper(name: string, jail: string, args: string[] = [], policy?: string) {
  const directory = mkdtempSync(join(import.meta.dirname, ".shell-test-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const jailPath = join(directory, "ownbot-jail");
  const shellPath = join(directory, name);
  const wrapperPath = join(directory, "jailed-bash");
  writeFileSync(jailPath, `#!/bin/sh\n${jail}\n`, { mode: 0o700 });
  writeFileSync(wrapperPath, wrapper.replace("/opt/ownbot/bin/ownbot-jail", `"${jailPath}"`), { mode: 0o500 });
  if (name !== "jailed-bash") symlinkSync(wrapperPath, shellPath);
  return spawnSync(shellPath, args, {
    encoding: "utf8",
    env: {
      HOME: "/opt/ownbot/provider-home", SHELL: shellPath,
      PATH: "/opt/ownbot/shell-shims:/usr/bin:/bin", HTTP_PROXY: "http://egress-proxy:4750",
      ANTHROPIC_API_KEY: "fixture-key", OWNBOT_MCP_TOKEN: "fixture-token",
      ...(policy === undefined ? {} : { SANDBOX_SHELL_ISOLATION: policy }),
    },
  });
}

test.each([["jailed-bash", "bash"], ["bash", "bash"], ["jailed-sh", "sh"], ["sh", "sh"]])(
  "%s forwards argv to the jailed %s with a command-only environment",
  (wrapperName, shell) => {
    const command = "printf '%s' 'spaces; $HOME'";
    const result = runWrapper(wrapperName, [
      "printf '%s\\n' \"$@\"",
      "printf '%s\\n' \"$HOME\" \"$SHELL\" \"$PATH\" \"$HTTP_PROXY\" \"${ANTHROPIC_API_KEY-unset}\" \"${OWNBOT_MCP_TOKEN-unset}\"",
    ].join("\n"), ["-c", command]);
    expect(result.status).toBe(0);
    expect(result.stdout.trimEnd().split("\n")).toEqual([
      "--write", "/workspace", "--write", "/tmp", "--", `/bin/${shell}`, "-c", command,
      "/workspace", `/bin/${shell}`, "/usr/local/bin:/usr/bin:/bin:/workspace/.local/bin", "http://egress-proxy:4750", "unset", "unset",
    ]);
  },
);

test("the required policy reaches the jail and its refusal becomes the shell's exit status", () => {
  const result = runWrapper("jailed-bash", 'test "$SANDBOX_SHELL_ISOLATION" = required || exit 1; exit 126', ["-c", "printf unjailed"], "required");
  expect(result.status).toBe(126);
  expect(result.stdout).toBe("");
});
