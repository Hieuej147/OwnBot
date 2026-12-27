import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { type CommandJobStatus, type ProcessFrame, SANDBOX_EGRESS_PROXY_URL, SANDBOX_FRAME_MAX_BYTES, SANDBOX_OUTPUT_MAX_BYTES, SANDBOX_WORKSPACE, ShellIsolationModeSchema, type ShellIsolationMode, TEAM_COMPUTER_SHARED } from "../../../packages/contracts/src/sandbox.ts";

/** Python bridge process ids of open owner terminals; their PTY sessions are not strays. */
export const terminalBridges = new Set<number>();

export const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin";
export const COMMAND_PATH = `${SYSTEM_PATH}:${SANDBOX_WORKSPACE}/.local/bin`;
const SHELL_JAIL = "/opt/ownbot/bin/ownbot-jail";

/**
 * Commands receive an explicit environment so host credentials and runtime hooks cannot leak.
 * The proxy variables point to the bot's own egress proxy without credentials. NO_PROXY is empty.
 */
export const COMMAND_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: COMMAND_PATH,
  HOME: SANDBOX_WORKSPACE,
  // The account's login shell is the jailing shim, for provider CLIs. A command that already runs in
  // the jail starts shells (tmux panes, editors) directly: a jail inside the jail cannot list /opt.
  SHELL: "/bin/bash",
  LANG: "C.UTF-8",
  TERM: "dumb",
  TMPDIR: `${SANDBOX_WORKSPACE}/.cache/tmp`,
  XDG_CACHE_HOME: `${SANDBOX_WORKSPACE}/.cache`,
  PYTHONUSERBASE: `${SANDBOX_WORKSPACE}/.local`,
  // Debian marks the system interpreter as externally managed. The read-only
  // image still prevents writes to it, and pip defaults to a user install.
  PIP_BREAK_SYSTEM_PACKAGES: "1",
  npm_config_prefix: `${SANDBOX_WORKSPACE}/.local`,
  npm_config_cache: `${SANDBOX_WORKSPACE}/.cache/npm`,
  COREPACK_HOME: `${SANDBOX_WORKSPACE}/.cache/corepack`,
  UV_CACHE_DIR: `${SANDBOX_WORKSPACE}/.cache/uv`,
  UV_TOOL_DIR: `${SANDBOX_WORKSPACE}/.local/share/uv/tools`,
  UV_TOOL_BIN_DIR: `${SANDBOX_WORKSPACE}/.local/bin`,
  UV_PYTHON_INSTALL_DIR: `${SANDBOX_WORKSPACE}/.local/share/uv/python`,
  HTTP_PROXY: SANDBOX_EGRESS_PROXY_URL,
  HTTPS_PROXY: SANDBOX_EGRESS_PROXY_URL,
  http_proxy: SANDBOX_EGRESS_PROXY_URL,
  https_proxy: SANDBOX_EGRESS_PROXY_URL,
  NO_PROXY: "",
  no_proxy: "",
  ...(process.env.SANDBOX_SHELL_JAIL === "namespace" ? { SANDBOX_SHELL_JAIL: "namespace" } : {}),
  SANDBOX_SHELL_ISOLATION: process.env.SANDBOX_SHELL_ISOLATION ?? "best-effort",
});

export function probeShellIsolation(): ShellIsolationMode {
  const result = spawnSync(SHELL_JAIL, ["--probe"], {
    cwd: SANDBOX_WORKSPACE, env: COMMAND_ENV, encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"], timeout: 2_000, killSignal: "SIGKILL",
  });
  if (result.status !== 0) return "none";
  const parsed = ShellIsolationModeSchema.safeParse(result.stdout.trim());
  return parsed.success ? parsed.data : "none";
}

/** How long a command gets after SIGTERM before SIGKILL, on timeout, abort or after it exits. */
export const KILL_GRACE_MS = 2_000;

export interface RunCommandOptions {
  command: string;
  /** The working directory: a path the caller opened beneath the workspace (e.g. /proc/self/fd/N). */
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
  managed?: true;
  /** What the command left running once it ended (default: strayProcesses). */
  strays?: () => number[];
  /** Gets each frame in order; the exit frame last. */
  onFrame(frame: ProcessFrame): void;
}

/** Cuts `text` into pieces of at most `max` UTF-8 bytes at code point boundaries. */
function pieces(text: string, max: number): string[] {
  const out: string[] = [];
  let piece = "";
  let size = 0;
  for (const char of text) {
    const width = Buffer.byteLength(char);
    if (size + width > max) {
      out.push(piece);
      piece = "";
      size = 0;
    }
    piece += char;
    size += width;
  }
  if (piece !== "") out.push(piece);
  return out;
}

const killGroup = (child: ChildProcess, signal: NodeJS.Signals): void => {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group is gone.
  }
};

/**
 * SIGKILLs every process in a session, then waits (at most ~1s) until none is left alive. A child
 * spawned detached leads its own session, and CLIs put helpers in other process groups of that
 * session (Codex's code-mode host): killing only the group left them running as strays.
 */
export async function killSession(sessionId: number | undefined, list: () => ProcessInfo[] = readProcesses): Promise<void> {
  if (!sessionId) return;
  for (let attempt = 0; attempt < 50; attempt++) {
    const alive = list().filter((proc) => proc.session === sessionId && proc.state !== "Z" && proc.pid !== process.pid);
    if (alive.length === 0) return;
    for (const { pid } of alive) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  session: number;
  state: string;
  uid: number;
  startTime?: string;
}

/**
 * Reads process entries from /proc. Returns an empty array or skips any process that exits
 * while being inspected.
 */
export function readProcesses(): ProcessInfo[] {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .flatMap((pid) => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const status = readFileSync(`/proc/${pid}/status`, "utf8");
        const uidMatch = status.match(/^Uid:\s+(\d+)/m);
        if (!fields[0] || !fields[1] || !fields[3] || !uidMatch) return [];
        return [{
          pid,
          state: fields[0],
          ppid: Number(fields[1]),
          session: Number(fields[3]),
          uid: Number(uidMatch[1]),
          startTime: fields[19],
        }];
      } catch {
        return [];
      }
    });
}

export function descendantProcessIds(processes: readonly ProcessInfo[], roots: ReadonlySet<number>): Set<number> {
  const children = new Map<number, number[]>();
  for (const { pid, ppid } of processes) {
    const siblings = children.get(ppid);
    if (siblings) siblings.push(pid);
    else children.set(ppid, [pid]);
  }
  const descendants = new Set(roots);
  for (const parent of descendants) {
    for (const pid of children.get(parent) ?? []) descendants.add(pid);
  }
  return descendants;
}

/** A descendant that created a new POSIX session is attributable while its ancestry is intact. */
export function killSessionDescendants(leader: number | undefined): void {
  if (leader === undefined) return;
  const processes = readProcesses();
  if (processes.find(({ pid }) => pid === leader)?.ppid !== process.pid) return;
  const descendants = descendantProcessIds(processes, new Set([leader]));
  for (const proc of processes) {
    if (descendants.has(proc.pid) && proc.session !== leader) killProcess(proc);
  }
}

function killProcess(proc: ProcessInfo): void {
  if (proc.uid !== process.getuid?.() || proc.state === "Z" || !proc.startTime) return;
  try {
    const stat = readFileSync(`/proc/${proc.pid}/stat`, "utf8");
    if (stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] === proc.startTime) process.kill(proc.pid, "SIGKILL");
  } catch { /* the process exited */ }
}

/**
 * Pure filter that identifies stray processes.
 * Excludes:
 * - init (pid 1) and this API process (selfPid)
 * - zombie processes (state "Z")
 * - desktop processes (real UID 1001)
 * - the active terminal's python bridge process (bridgePids)
 * - processes in sessions belonging to the terminal (derived from the PTY child whose ppid is a bridge pid).
 *
 * - descendants of an active terminal bridge that can still be attributed to it
 * - checks the host runs in this container. Their parent is outside the PID namespace (0); a process
 *   started in here is reparented to init (1) instead, so it cannot look like one.
 */
export function filterStrayProcesses(
  processes: readonly ProcessInfo[],
  bridgePids: ReadonlySet<number> = new Set(),
  selfPid = process.pid,
): number[] {
  // Derive terminal session ids: any process whose parent pid is a registered bridge pid (the PTY child).
  const terminalSessions = new Set<number>();
  for (const proc of processes) {
    if (bridgePids.has(proc.ppid)) {
      terminalSessions.add(proc.session);
    }
  }
  const attributed = descendantProcessIds(processes, bridgePids);
  const hostChecks = descendantProcessIds(processes, new Set(processes.filter(({ pid, ppid }) => ppid === 0 && pid !== 1).map(({ pid }) => pid)));

  const strays: number[] = [];
  for (const proc of processes) {
    if (proc.pid === 1 || proc.pid === selfPid) continue;
    if (proc.state === "Z") continue;
    // Desktop children can appear after boot. UID 1000 cannot create a process with real UID 1001.
    if (proc.uid === 1001) continue;
    if (attributed.has(proc.pid) || hostChecks.has(proc.pid)) continue;
    // Terminal session leader and child processes in the terminal session.
    if (terminalSessions.has(proc.session)) continue;

    strays.push(proc.pid);
  }
  return strays;
}

/**
 * Process ids in this PID namespace other than init (1), this API, desktop processes (uid 1001),
 * the active terminal bridge, and processes in sessions belonging to the terminal: what a command
 * left running. setsid or a double fork escapes a process group; the lifecycle removes a computer
 * with stray processes.
 */
export function strayProcesses(exclude: ReadonlySet<number> = terminalBridges): number[] {
  return filterStrayProcesses(readProcesses(), exclude);
}

export function killStrayProcesses(pids: number[]): void {
  const processes = readProcesses();
  const strays = new Set(filterStrayProcesses(processes, terminalBridges));
  const detected = new Set(pids);
  for (const proc of processes) {
    if (detected.has(proc.pid) && strays.has(proc.pid)) killProcess(proc);
  }
}

/**
 * The jail and its options that run a command, ending with "--". Host tests exercise process
 * management without an image: there the command runs directly. The installed runtime always jails.
 */
export function shellJail(options: string[]): string[] {
  const jailed = process.env.NODE_ENV !== "test" || import.meta.url.startsWith("file:///opt/ownbot/");
  if (!jailed) return [];
  if (process.env.OWNBOT_TEAM_SHARED === "1") options.push("--write", TEAM_COMPUTER_SHARED);
  if (process.env.OWNBOT_TEAM_READ_ONLY === "1") options.push("--read", TEAM_COMPUTER_SHARED);
  return [SHELL_JAIL, ...options, "--"];
}

/** Programs expect TMPDIR to exist, and a command may have cleared the cache. */
export function ensureCommandTemp(): void {
  try { mkdirSync(COMMAND_ENV.TMPDIR!, { recursive: true, mode: 0o700 }); } catch { /* The command reports its own error. */ }
}

/**
 * Runs jailed Bash in its own process group with COMMAND_ENV.
 * stdout and stderr go out as frames of at most SANDBOX_FRAME_MAX_BYTES, at most
 * SANDBOX_OUTPUT_MAX_BYTES in all (the rest is read and dropped: truncated). On timeout or abort
 * the group gets SIGTERM, then SIGKILL after KILL_GRACE_MS; once the command exits its group is
 * killed too. Resolves after the one exit frame.
 */
export function runCommand(options: RunCommandOptions): Promise<void> {
  const managed = options.managed === true;
  ensureCommandTemp();
  // Linux limits one argv string to 128 KiB. Keep long scripts on an unlinked fd
  // so Bash has the same stdin as for a short command and the script is cleaned on exit.
  let scriptFd: number | undefined;
  if (Buffer.byteLength(options.command) >= 128 * 1024) {
    const directory = mkdtempSync(join(tmpdir(), "ownbot-command-"));
    const script = join(directory, "script");
    try {
      writeFileSync(script, options.command, { mode: 0o600, flag: "wx" });
      scriptFd = openSync(script, "r");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  const command = scriptFd === undefined ? ["-c", options.command] : ["/proc/self/fd/3"];
  const program = managed ? "/usr/bin/python3" : "/bin/bash";
  const args = managed
    ? ["-I", fileURLToPath(new URL("./shell-job.py", import.meta.url)), COMMAND_PATH, ...command]
    : ["--noprofile", "--norc", ...command];
  const [launcher = program, ...launcherArgs] = shellJail(scriptFd === undefined ? [] : ["--script-fd"]);
  const child = (() => {
    try {
      return spawn(launcher, launcherArgs.length ? [...launcherArgs, program, ...args] : args, {
        cwd: options.cwd,
        env: managed ? { ...COMMAND_ENV, PATH: SYSTEM_PATH } : { ...COMMAND_ENV },
        detached: true,
        stdio: ["ignore", "pipe", "pipe", ...(scriptFd === undefined ? [] : [scriptFd])],
      });
    } finally {
      if (scriptFd !== undefined) closeSync(scriptFd);
    }
  })();
  let sent = 0;
  let truncated = false;
  let timedOut = false;
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  const emit = (stream: "stdout" | "stderr", text: string): void => {
    if (text === "" || truncated) return;
    const room = SANDBOX_OUTPUT_MAX_BYTES - sent;
    let kept = text;
    if (Buffer.byteLength(text) > room) {
      truncated = true;
      kept = pieces(text, room)[0] ?? "";
      if (Buffer.byteLength(kept) > room) kept = "";
    }
    for (const piece of pieces(kept, SANDBOX_FRAME_MAX_BYTES)) {
      sent += Buffer.byteLength(piece);
      options.onFrame({ type: stream, data: piece });
    }
  };
  child.stdout!.on("data", (chunk: Buffer) => emit("stdout", decoders.stdout.write(chunk)));
  child.stderr!.on("data", (chunk: Buffer) => emit("stderr", decoders.stderr.write(chunk)));

  let killTimer: NodeJS.Timeout | undefined;
  let pipeTimer: NodeJS.Timeout | undefined;
  const stop = (): void => {
    if (managed) child.kill("SIGTERM");
    else {
      killSessionDescendants(child.pid);
      killGroup(child, "SIGTERM");
    }
    killTimer ??= setTimeout(() => killGroup(child, "SIGKILL"), KILL_GRACE_MS);
  };
  const deadline = setTimeout(() => {
    timedOut = true;
    stop();
  }, options.timeoutMs);
  const onAbort = (): void => stop();
  options.signal.addEventListener("abort", onAbort, { once: true });
  if (options.signal.aborted) stop();

  return new Promise((resolve) => {
    let exitCode: number | null = null;
    let exited = false;
    let finished = false;
    let closed = 0;
    const finish = (): void => {
      if (finished || !exited || closed < 2) return;
      finished = true;
      clearTimeout(deadline);
      options.signal.removeEventListener("abort", onAbort);
      for (const stream of ["stdout", "stderr"] as const) emit(stream, decoders[stream].end());
      // Background children of the group go with it; their pipes no longer hold the frame back.
      killGroup(child, "SIGKILL");
      if (killTimer) clearTimeout(killTimer);
      if (pipeTimer) clearTimeout(pipeTimer);
      void killSession(child.pid).finally(() => {
        options.onFrame({ type: "exit", code: exitCode, timedOut, truncated, clean: (options.strays ?? strayProcesses)().length === 0 });
        resolve();
      });
    };
    child.on("error", () => {
      if (launcherArgs.length && child.pid === undefined) {
        exitCode = 126;
        emit("stderr", "ownbot-jail: could not start\n");
      }
      exited = true;
      closed = 2;
      finish();
    });
    child.on("exit", (code) => {
      exitCode = code;
      exited = true;
      // A background child may keep a pipe open: the group is killed so the pipes close; one that
      // left the group (setsid) is cut off once the grace is over, and the computer is not clean.
      if (!managed) killGroup(child, "SIGTERM");
      pipeTimer = setTimeout(() => {
        killGroup(child, "SIGKILL");
        child.stdout!.destroy();
        child.stderr!.destroy();
      }, KILL_GRACE_MS).unref();
      finish();
    });
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.on("close", () => {
        closed += 1;
        finish();
      });
    }
  });
}

/** One managed shell per runtime. Completed results are bounded and live with that runtime. */
export function createShellJobs(strays: () => number[], run = runCommand) {
  const jobs = new Map<string, { status: CommandJobStatus; abort: AbortController; done: Promise<void> }>();
  let active = false;
  let dirty = false;
  function status(id: string) {
    const job = jobs.get(id);
    return job && { ...job.status };
  }
  return {
    get active() { return active; },
    get dirty() { return dirty; },
    status,
    start(id: string, options: Pick<RunCommandOptions, "command" | "cwd" | "timeoutMs">) {
      const existing = status(id);
      if (existing) return existing;
      if (active || dirty) return undefined;
      if (jobs.size >= 32) jobs.delete(jobs.keys().next().value!);
      const abort = new AbortController();
      const result: CommandJobStatus = { jobId: id, status: "running", exitCode: null, stdout: "", stderr: "", truncated: false };
      active = true;
      const done = run({ ...options, signal: abort.signal, managed: true, strays, onFrame(frame) {
        if (frame.type === "stdout" || frame.type === "stderr") {
          result[frame.type] += frame.data;
          return;
        }
        dirty = !frame.clean;
        result.exitCode = frame.code;
        result.truncated = frame.truncated;
        result.status = !frame.clean ? "failed" : abort.signal.aborted ? "cancelled" : frame.timedOut ? "timed_out" : frame.code === 0 ? "completed" : "failed";
        active = false;
      } }).catch(() => {
        active = false;
        dirty = true;
        result.status = "failed";
      });
      jobs.set(id, { status: result, abort, done });
      return { ...result };
    },
    async cancel(id: string) {
      const job = jobs.get(id);
      if (job?.status.status === "running") {
        job.abort.abort();
        await job.done;
      }
      return status(id);
    },
  };
}
