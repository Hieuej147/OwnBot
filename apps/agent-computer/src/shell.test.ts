import { ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import type { ProcessFrame } from "../../../packages/contracts/src/sandbox.ts";
import { COMMAND_PATH, runCommand } from "./shell.ts";

vi.mock("node:child_process", { spy: true });

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

test.each([false, true])("launches through the jail with managed mode %s", async (managed) => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("OWNBOT_TEAM_SHARED", undefined);
  const command = "printf '%s' 'an argument with spaces'";
  vi.mocked(spawn).mockImplementation(() => fakeChild());

  await run(command, managed);

  const args = managed
    ? ["--", "/usr/bin/python3", "-I", expect.stringMatching(/\/shell-job\.py$/), COMMAND_PATH, "-c", command]
    : ["--", "/bin/bash", "--noprofile", "--norc", "-c", command];
  expect(spawn).toHaveBeenCalledExactlyOnceWith("/opt/ownbot/bin/ownbot-jail", args,
    expect.objectContaining({ stdio: ["ignore", "pipe", "pipe"], detached: true }));
});

test("the jail gets Team shared storage when the runtime has that mount", async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("OWNBOT_TEAM_SHARED", "1");
  vi.mocked(spawn).mockImplementation(() => fakeChild());

  await run("true", false);

  expect(spawn).toHaveBeenCalledExactlyOnceWith("/opt/ownbot/bin/ownbot-jail",
    ["--write", "/team/shared", "--", "/bin/bash", "--noprofile", "--norc", "-c", "true"], expect.any(Object));
});

test.each([false, true])("passes a long script on fd 3 with managed mode %s", async (managed) => {
  vi.stubEnv("NODE_ENV", "production");
  const command = "#".padEnd(128 * 1024, "a") + "\nprintf done";
  vi.mocked(spawn).mockImplementation((_program, args, options) => {
    expect(args?.at(-1)).toBe("/proc/self/fd/3");
    expect(options?.stdio).toEqual(["ignore", "pipe", "pipe", expect.any(Number)]);
    expect(readFileSync((options!.stdio as number[])[3]!, "utf8")).toBe(command);
    return fakeChild();
  });

  await run(command, managed);

  expect(spawn).toHaveBeenCalledExactlyOnceWith("/opt/ownbot/bin/ownbot-jail", expect.any(Array), expect.any(Object));
});

test("a missing jail fails the command with exit 126 without retrying", async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.mocked(spawn).mockImplementation(() => fakeChild(new Error("ENOENT")));

  expect(await run("printf never", false)).toEqual([
    { type: "stderr", data: "ownbot-jail: could not start\n" },
    { type: "exit", code: 126, timedOut: false, truncated: false, clean: true },
  ]);
  expect(spawn).toHaveBeenCalledTimes(1);
});

function fakeChild(error?: Error): ChildProcess {
  const child = Object.assign(new ChildProcess(), { stdout: new PassThrough(), stderr: new PassThrough() });
  queueMicrotask(() => {
    if (error) child.emit("error", error);
    else child.emit("exit", 0);
    child.stdout.destroy();
    child.stderr.destroy();
  });
  return child;
}

async function run(command: string, managed: boolean): Promise<ProcessFrame[]> {
  const frames: ProcessFrame[] = [];
  await runCommand({ command, cwd: ".", timeoutMs: 5_000, signal: new AbortController().signal,
    ...(managed ? { managed: true } : {}), strays: () => [], onFrame: (frame) => frames.push(frame) });
  return frames;
}
