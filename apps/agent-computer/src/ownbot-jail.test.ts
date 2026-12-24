import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";

const linuxTest = test.runIf(process.platform === "linux");
let paths: { root: string; workspace: string; privatePaths: string[]; jail: string; fallback: string; none: string };

beforeAll(() => {
  if (process.platform !== "linux") return;
  const root = mkdtempSync(join(tmpdir(), "ownbot-jail-test-"));
  const privatePaths = ["provider-home", "team-login", "ownbot-desktop"].map((name) => join(root, name));
  paths = { root, workspace: join(root, "workspace"), privatePaths, jail: join(root, "jail"), fallback: join(root, "fallback"), none: join(root, "none") };
  for (const directory of [paths.workspace, ...privatePaths]) mkdirSync(directory);
  for (const directory of privatePaths) writeFileSync(join(directory, "credential"), "fixture");

  // Use temporary mount targets and simulate unavailable syscalls in separate test binaries.
  // The production binary has no option to change these paths or force a fallback.
  let privatePathIndex = 0;
  const source = readFileSync(new URL("../guard/ownbot_jail.c", import.meta.url), "utf8")
    .replace('"/workspace"', JSON.stringify(paths.workspace))
    .replace('"/tmp"', JSON.stringify(paths.workspace))
    .replace(/"\/(?:opt\/ownbot\/(?:provider-home|team-login)|var\/lib\/ownbot-desktop)"/g,
      () => JSON.stringify(privatePaths[privatePathIndex++]));
  expect(privatePathIndex).toBe(privatePaths.length);
  const noLandlock = source.replace("syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION)", "(errno = ENOSYS, -1L)");
  expect(noLandlock).not.toBe(source);
  const noNamespaces = noLandlock.replace(/\bclone\(/g, "unavailable_clone(").replace("static const char workspace",
    "#define unavailable_clone(fn, stack, flags, setup) ((void)(fn), (void)(stack), (void)(flags), (void)(setup), errno = EPERM, -1)\nstatic const char workspace");
  for (const [binary, code] of [[paths.jail, source], [paths.fallback, noLandlock], [paths.none, noNamespaces]] as const) {
    const fixture = binary + ".c";
    writeFileSync(fixture, code);
    const build = spawnSync("gcc", ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", fixture, "-o", binary], { encoding: "utf8" });
    expect(build.status, build.stderr || String(build.error)).toBe(0);
  }
});

afterAll(() => {
  if (paths) rmSync(paths.root, { force: true, recursive: true });
});

function jail(binary: string, args: string[], policy?: string) {
  return spawnSync(binary, args, {
    cwd: paths.workspace, encoding: "utf8", timeout: 5_000,
    env: { PATH: "/usr/bin:/bin", ...(policy === undefined ? {} : { SANDBOX_SHELL_ISOLATION: policy }) },
  });
}

linuxTest("probe reports none even when policy requires isolation", () => {
  expect(jail(paths.none, ["--probe"], "required")).toMatchObject({ status: 0, stdout: "none\n", stderr: "" });
});

linuxTest("required refuses execution when neither isolation backend works", () => {
  const result = jail(paths.none, ["--", "/bin/echo", "executed"], "required");
  expect(result).toMatchObject({ status: 126, stdout: "" });
  expect(result.stderr).toContain("shell isolation is unavailable");
});

linuxTest.each([undefined, "best-effort"])("allows a quiet fallback with policy %s", (policy) => {
  expect(jail(paths.none, ["--", "/bin/echo", "executed"], policy)).toMatchObject({ status: 0, stdout: "executed\n", stderr: "" });
});

linuxTest("Landlock keeps the existing file rules", (context) => {
  const probe = jail(paths.jail, ["--probe"]);
  expect(probe).toMatchObject({ status: 0, stderr: "" });
  expect(probe.stdout).toMatch(/^(landlock|namespace|none)\n$/);
  if (probe.stdout !== "landlock\n") context.skip(true, "Host Landlock is unavailable");
  const [privateHome] = paths.privatePaths;
  expect(jail(paths.jail, ["--", "/bin/sh", "-ec", 'echo ok > result; test "$(cat result)" = ok; ! cat "$1/credential" 2>/dev/null', "sh", privateHome!], "required")).toMatchObject({ status: 0, stderr: "" });
  expect(jail(paths.jail, ["--read", privateHome!, "--", "/bin/true"], "required").status).toBe(126);
});

// Bot tools such as tmux and local databases talk over Unix sockets in their own directories.
linuxTest("Landlock lets a command connect to a Unix socket it can reach", async (context) => {
  if (jail(paths.jail, ["--probe"]).stdout !== "landlock\n") context.skip(true, "Host Landlock is unavailable");
  const socket = join(paths.workspace, "tool.sock");
  const server = createServer((connection) => connection.end("pong"));
  server.listen(socket);
  await once(server, "listening");
  try {
    const script = 'import socket, sys; s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); print(s.recv(4).decode())';
    const child = spawn(paths.jail, ["--", "/usr/bin/python3", "-I", "-c", script, socket], {
      cwd: paths.workspace, env: { PATH: "/usr/bin:/bin", SANDBOX_SHELL_ISOLATION: "required" },
    });
    const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk; });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk; });
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    expect(result).toMatchObject({ status: 0, stdout: "pong\n" });
  } finally {
    server.close();
  }
});

linuxTest("namespace fallback hides private mounts and the parent process and drops capabilities", async (context) => {
  const probe = jail(paths.fallback, ["--probe"]);
  expect(probe).toMatchObject({ status: 0, stderr: "" });
  expect(probe.stdout).toMatch(/^(namespace|none)\n$/);
  if (probe.stdout !== "namespace\n") {
    const host = spawnSync("unshare", ["--user", "--map-current-user", "--mount", "--pid", "--fork", "--mount-proc", "/bin/true"]);
    expect(host.status, "Host supports user, mount and PID namespaces but jail rejected namespace setup").not.toBe(0);
    context.skip(true, "Host does not permit the required user, mount and PID namespace operations");
  }
  const command = [
    'test "$$" -eq 2; test "$PPID" -eq 1',
    'test ! -e "/proc/$1"; shift',
    'for directory do test -z "$(ls -A "$directory")"; test ! -e "$directory/credential"; if touch "$directory/new" 2>/dev/null; then exit 1; fi; done',
    'awk \'/^(Cap(Inh|Prm|Eff|Bnd|Amb)):/{if ($2 !~ /^0+$/) exit 1} /^NoNewPrivs:/{if ($2 != 1) exit 1}\' /proc/self/status',
    'echo ok > result; test "$(cat result)" = ok',
  ].join("\n");
  expect(jail(paths.fallback, ["--", "/bin/sh", "-ec", command, "sh", String(process.pid), ...paths.privatePaths], "required")).toMatchObject({ status: 0, stderr: "" });
  expect(jail(paths.fallback, ["--", "/bin/sh", "-c", "exit 42"], "required")).toMatchObject({ status: 42, stderr: "" });
  for (const directory of paths.privatePaths) expect(readFileSync(join(directory, "credential"), "utf8")).toBe("fixture");

  const script = join(paths.root, "script");
  writeFileSync(script, "test ! -e /proc/self/fd/4 && echo script");
  const fd = openSync(script, "r");
  try {
    rmSync(script);
    const result = spawnSync(paths.fallback, ["--script-fd", "--", "/bin/bash", "/proc/self/fd/3"], {
      cwd: paths.workspace, encoding: "utf8", timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe", fd, fd], env: { SANDBOX_SHELL_ISOLATION: "required" },
    });
    expect(result).toMatchObject({ status: 0, stdout: "script\n", stderr: "" });
  } finally {
    closeSync(fd);
  }

  const child = spawn(paths.fallback, ["--", "/bin/sh", "-c", "trap 'exit 47' TERM; echo ready; while true; do sleep 0.05; done"], {
    cwd: paths.workspace, env: { SANDBOX_SHELL_ISOLATION: "required" },
  });
  context.onTestFinished(() => { child.kill("SIGKILL"); });
  const deadline = AbortSignal.timeout(2_000);
  await once(child.stdout, "data", { signal: deadline });
  const exit = once(child, "exit", { signal: deadline });
  child.kill("SIGTERM");
  await expect(exit).resolves.toEqual([47, null]);
});
