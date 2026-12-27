import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** The supervisor's computer runtimes (apps/supervisor/src/spec.ts). */
type ComputerRuntime = "runc" | "runsc";

/**
 * The container runtime the Docker suites create bot computers with. Set SANDBOX_TEST_RUNTIME=runsc
 * to run them on gVisor after registering it with Docker; runc is the default, as in production.
 */
export function dockerTestRuntime(env: Record<string, string | undefined> = process.env): ComputerRuntime {
  const runtime = env.SANDBOX_TEST_RUNTIME ?? "runc";
  if (runtime !== "runc" && runtime !== "runsc") throw new Error("SANDBOX_TEST_RUNTIME must be runc or runsc");
  return runtime;
}

function docker(args: string[]): string {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout: 10_000 });
  if (result.status !== 0) throw new Error(result.stderr.trim() || `Docker exited with status ${result.status}`);
  return result.stdout.trim();
}

/**
 * Reads cgroup v2 files of a running computer, one string per file. A runc computer reads its own
 * /sys/fs/cgroup. gVisor shows no cgroup v2 files inside the sandbox, so a runsc computer's files come
 * from its cgroup on the host, which enforces the limits for the whole sandbox.
 */
export function computerCgroup(container: string, files: string[], runtime = dockerTestRuntime()): string[] {
  if (runtime === "runc") {
    return files.map((file) => docker(["exec", container, "cat", `/sys/fs/cgroup/${file}`]));
  }
  const id = docker(["inspect", "--format", "{{.Id}}", container]);
  const directory = docker(["info", "--format", "{{.CgroupDriver}}"]) === "systemd"
    ? `/sys/fs/cgroup/system.slice/docker-${id}.scope` : `/sys/fs/cgroup/docker/${id}`;
  return files.map((file) => readFileSync(`${directory}/${file}`, "utf8").trim());
}
