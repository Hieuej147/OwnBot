import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import {
  AGENT_STDIO_MAX_BYTES,
  AGENT_NAMED_KEY,
  AGENT_STDIO_MAX_CHUNK,
  AgentStdioInputSchema,
  AgentStdioRequestSchema,
  agentKeyEnvironment,
  CODEX_KEY_FLAGS,
  OPENCODE_GO_KEY,
  readAgentStdioLines,
  AGENT_STDIO_INPUT_MAX_LINE,
  AGENT_STDIO_MAX_LINE,
  TEAM_CLI_LOGIN,
  type AgentStdioFailure,
  type SandboxAuthority,
} from "../../../packages/contracts/src/sandbox.ts";
import { ModelGatewayProviderSchema, type ModelGatewayMode, type PiGatewayBackend } from "../../../packages/contracts/src/providers.ts";
import { openModelRelay, providerGatewayLaunch } from "./model-relay.ts";
import { openMcpRelay } from "./mcp-relay.ts";
import { enableCursorOwnBotMcp } from "./cursor-mcp.ts";
import { COMMAND_ENV, COMMAND_PATH, ensureCommandTemp, KILL_GRACE_MS, killSession, killSessionDescendants, killStrayProcesses } from "./shell.ts";
import type { Workspace } from "./workspace.ts";

/** Where the provider's sign-in lives (the home volume) and the file its pasted API key is in. */
const PROVIDER_HOME = "/opt/ownbot/provider-home";
const PROVIDER_KEY_FILE = `${PROVIDER_HOME}/.ownbot-api-key`;
const JAILED_BASH = "/opt/ownbot/bin/jailed-bash";
const SHELL_SHIM_DIR = "/opt/ownbot/shell-shims";
const SHELL_SHIM_PROVIDERS = new Set(["codex", "antigravity", "cursor", "kimi", "devin", "copilot", "hermes", "grok", "muse"]);

export interface AgentProfile {
  command: string;
  args: string[];
  /** Replaces COMMAND_ENV's HOME and adds the provider's own settings (telemetry and updates off). */
  env?: Readonly<Record<string, string>>;
  /** The variable the pasted API key goes in, read from the home volume when the CLI starts. */
  keyEnv?: string;
  /** Arguments the CLI needs, before any other, to use the key instead of its sign-in. */
  keyArgs?: readonly string[];
  signedInFile?: string;
  teamKey?: true;
  modelGateway?: true;
}

/**
 * The catalog `{profiles: {key: {command, args}}}`: absolute executables outside the workspace and
 * the temporary directories only, never a script the bot could have written. Missing file: no profile.
 */
export function loadAgentCatalog(path: string): ReadonlyMap<string, AgentProfile> {
  if (!existsSync(path)) return new Map();
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { profiles?: Record<string, { command?: unknown; args?: unknown }> };
  const profiles = new Map<string, AgentProfile>();
  for (const [key, entry] of Object.entries(parsed.profiles ?? {})) {
    const { command, args = [] } = entry;
    const valid =
      /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(key) &&
      typeof command === "string" &&
      command.startsWith("/") &&
      !/^\/(workspace|tmp|run|proc|dev)(\/|$)/.test(command) &&
      Array.isArray(args) &&
      args.every((arg) => typeof arg === "string" && !/^\/(workspace|tmp|run)(\/|$)/.test(arg));
    if (!valid) throw new Error(`invalid agent catalog entry ${JSON.stringify(key)}`);
    profiles.set(key, { command: command as string, args: args as string[] });
  }
  return profiles;
}

/**
 * The image's catalog plus, in a provider's agent computer, that provider's locked CLI under its
 * id (the supervisor's OWNBOT_AGENT_* settings). Anything malformed fails startup.
 */
export function agentCatalog(base: ReadonlyMap<string, AgentProfile>, env: NodeJS.ProcessEnv): ReadonlyMap<string, AgentProfile> {
  const provider = env.OWNBOT_AGENT_PROVIDER;
  if (!provider) return base;
  const entry = env.OWNBOT_AGENT_ENTRY ?? "";
  const pairs = JSON.parse(env.OWNBOT_AGENT_ENV ?? "[]") as unknown;
  const keyEnv = env.OWNBOT_AGENT_KEY_ENV;
  const teamKey = env.OWNBOT_AGENT_TEAM_KEY === "1";
  const modelGateway = env.OWNBOT_AGENT_MODEL_GATEWAY === "1";
  const signedInFile = env.OWNBOT_AGENT_SIGNED_IN_FILE;
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(provider) || !entry.startsWith("/opt/ownbot/provider-runtime/") || entry.includes("..")
    || !Array.isArray(pairs) || !pairs.every((pair) => typeof pair === "string" && /^[A-Z_][A-Z0-9_]*=/.test(pair))
    || (modelGateway && (keyEnv || teamKey || signedInFile || !ModelGatewayProviderSchema.safeParse(provider).success))
    || (keyEnv !== undefined && !(provider === "pi" && keyEnv === AGENT_NAMED_KEY) && !/^[A-Z_][A-Z0-9_]*$/.test(keyEnv)) || (teamKey && !keyEnv)
    || (signedInFile !== undefined && (!signedInFile.startsWith(`${PROVIDER_HOME}/`) || signedInFile.includes("..")))) {
    throw new Error("invalid agent provider settings");
  }
  const settings = Object.fromEntries((pairs as string[]).map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
  if (provider === "claude") settings.CLAUDE_CODE_SHELL = JAILED_BASH;
  if (provider === "cline" || provider === "mistral") settings.SHELL = JAILED_BASH;
  if (provider === "opencode") {
    settings[OPENCODE_GO_KEY] = JSON.stringify({
      ...JSON.parse(settings[OPENCODE_GO_KEY] ?? "{}"), shell: JAILED_BASH,
      ...(teamKey ? { enabled_providers: ["opencode-go"] } : {}),
    });
  }
  // The launcher is absolute. Its children reach these shims through PATH, SHELL, or the
  // passwd login shell, which Codex runs by absolute path.
  if (SHELL_SHIM_PROVIDERS.has(provider)) {
    settings.PATH = `${SHELL_SHIM_DIR}:${settings.PATH ?? COMMAND_PATH}`;
    settings.SHELL = `${SHELL_SHIM_DIR}/bash`;
  }
  return new Map<string, AgentProfile>([...base, [provider, {
    command: entry, args: [], env: settings, keyEnv, signedInFile,
    ...(provider === "codex" && keyEnv ? { keyArgs: CODEX_KEY_FLAGS } : {}), ...(teamKey ? { teamKey: true } : {}), ...(modelGateway ? { modelGateway: true } : {}),
  }]]);
}

export function readTeamKey(keyEnv: string, path = `${TEAM_CLI_LOGIN}/.ownbot-api-key`): Record<string, string> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.size < 1 || file.size > 4096) throw new Error("Invalid Team provider key");
    const key = agentKeyEnvironment(keyEnv, readFileSync(fd, "utf8"));
    // Pi also supports a Copilot subscription token on private computers.
    if (!Object.keys(key).length || (keyEnv === AGENT_NAMED_KEY && "COPILOT_GITHUB_TOKEN" in key)) {
      throw new Error("Invalid Team provider key");
    }
    return key;
  } finally {
    closeSync(fd);
  }
}

export function agentLaunchEnvironment(profile: AgentProfile, credentials: Record<string, string>): Record<string, string> {
  const env = { ...COMMAND_ENV, ...profile.env, ...credentials };
  const config = profile.env?.[OPENCODE_GO_KEY];
  const keyConfig = credentials[OPENCODE_GO_KEY];
  if (config && keyConfig) {
    // The OpenCode Go key adds a provider to the same config variable as the shell and permissions.
    const managed = JSON.parse(config);
    const { provider } = JSON.parse(keyConfig);
    env[OPENCODE_GO_KEY] = JSON.stringify({ ...managed, provider: { ...managed.provider, ...provider } });
  }
  return env;
}

export function agentLaunchArguments(profile: AgentProfile, credentials: Record<string, string>): string[] {
  return Object.keys(credentials).length && profile.keyArgs ? [...profile.keyArgs, ...profile.args] : profile.args;
}

function profileKey(profile: AgentProfile): Record<string, string> {
  if (!profile.keyEnv) return {};
  if (profile.teamKey) return readTeamKey(profile.keyEnv);
  if (!existsSync(PROVIDER_KEY_FILE)) return {};
  return agentKeyEnvironment(profile.keyEnv, readFileSync(PROVIDER_KEY_FILE, "utf8"));
}

export interface AgentStdioOptions {
  catalog: ReadonlyMap<string, AgentProfile>;
  workspace: Workspace;
  checkAuthority(authority: SandboxAuthority, signature: string): boolean;
  onAuthorized?(authority: SandboxAuthority): boolean | void;
  onProcessSession?(pid: number | undefined): void;
  canSpawn?(): boolean;
  onDirty?(): void;
  strays(): number[];
}

function write(stream: NodeJS.WritableStream, data: string | Buffer): Promise<void> {
  return new Promise((resolve, reject) => stream.write(data, (error) => error ? reject(error) : resolve()));
}

const frame = (value: unknown): string => `${JSON.stringify(value)}\n`;
const finish = (socket: Duplex, value: unknown): void => {
  if (!socket.destroyed) socket.end(frame(value), () => socket.destroy());
};

export async function serveAgentStdio(socket: Duplex, options: AgentStdioOptions): Promise<void> {
  const handshake = setTimeout(() => socket.destroy(), 5_000);
  const lines = readAgentStdioLines(socket.iterator({ destroyOnReturn: false }), AGENT_STDIO_INPUT_MAX_LINE, AGENT_STDIO_MAX_LINE);
  try {
    const first = await lines.next();
    clearTimeout(handshake);
    const request = AgentStdioRequestSchema.safeParse(first.value);
    if (!request.success) { finish(socket, { type: "error", code: "invalid_request" }); return; }
    const { authority, signature, profile, cwd, args = [], relay = false, modelGateway, piBackend } = request.data;
    if (!options.checkAuthority(authority, signature)) { finish(socket, { type: "error", code: "authority_refused" }); return; }
    const executable = options.catalog.get(profile);
    if (!executable || Boolean(executable.modelGateway) !== Boolean(modelGateway) ||
      Boolean(piBackend) !== (profile === "pi" && modelGateway === "shared")) { finish(socket, { type: "error", code: "unknown_profile" }); return; }
    const fd = options.workspace.openDirectory(cwd ?? ".");
    try {
      if (options.onAuthorized?.(authority) === false) { finish(socket, { type: "error", code: "busy" }); return; }
      if (profile === "cursor" && relay && executable.env?.HOME === PROVIDER_HOME) {
        await enableCursorOwnBotMcp(join(PROVIDER_HOME, ".cursor")).catch(() => {});
      }
      await runAgent(socket, lines, { ...executable, args: [...executable.args, ...args] }, `/proc/self/fd/${fd}`, authority, relay, options, modelGateway ? { mode: modelGateway, profile, piBackend } : undefined);
    } finally {
      closeSync(fd);
    }
  } catch {
    finish(socket, { type: "error", code: "failed" });
  } finally {
    clearTimeout(handshake);
  }
}

function killGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try { process.kill(-child.pid, signal); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function runAgent(socket: Duplex, lines: AsyncIterator<unknown>, executable: AgentProfile, cwd: string, initialAuthority: SandboxAuthority, relayed: boolean, options: AgentStdioOptions, model?: { mode: ModelGatewayMode; profile: string; piBackend?: PiGatewayBackend }): Promise<void> {
  if (socket.destroyed) return;
  if (initialAuthority.expiresAt <= Date.now()) { finish(socket, { type: "exit", code: null, clean: true, failure: "authority_expired" }); return; }
  if (executable.signedInFile) {
    const status = await stat(executable.signedInFile).catch(() => undefined);
    await write(socket, frame({ type: "auth_status", hasSignInFile: Boolean(status?.isFile() && status.size > 0) }));
  }
  // The relay is announced before the CLI starts, so the worker can hand its address to the CLI.
  const relay = relayed ? await openMcpRelay((request) => write(socket, frame(request))) : undefined;
  let modelRelay: Awaited<ReturnType<typeof openModelRelay>> | undefined;
  let cleanupLaunch: (() => Promise<void>) | undefined;
  let child: ChildProcessWithoutNullStreams;
  try {
    if (relay) await write(socket, frame({ type: "relay", port: relay.port, token: relay.token }));
    // The CLI also finds the relay in its environment (Pi reads it in OwnBot's extension, pi-extension.ts).
    ensureCommandTemp();
    modelRelay = model ? await openModelRelay((request) => write(socket, frame(request)), { tls: model.profile === "codex" }) : undefined;
    const launch = model && modelRelay ? await providerGatewayLaunch(model.profile, model.mode, PROVIDER_HOME, modelRelay, {
      piBackend: model.piBackend, opencode: executable.env?.[OPENCODE_GO_KEY],
    }) : undefined;
    cleanupLaunch = launch?.cleanup;
    const key = launch ? {} : profileKey(executable);
    const env = { ...agentLaunchEnvironment(executable, key), ...launch?.env };
    if (relay) Object.assign(env, { OWNBOT_MCP_URL: `http://127.0.0.1:${relay.port}/mcp`, OWNBOT_MCP_TOKEN: relay.token });
    if (options.canSpawn?.() === false) {
      relay?.close();
      modelRelay?.close();
      await cleanupLaunch?.().catch(() => {});
      finish(socket, { type: "error", code: "busy" });
      return;
    }
    child = spawn(executable.command, [...launch?.args ?? [], ...agentLaunchArguments(executable, key)], { cwd, env, stdio: "pipe", detached: true });
    options.onProcessSession?.(child.pid);
  } catch {
    relay?.close();
    modelRelay?.close();
    await cleanupLaunch?.().catch(() => {});
    finish(socket, { type: "exit", code: null, clean: true, failure: "spawn_failed" });
    return;
  }
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingOutput = 0;
  let failure: AgentStdioFailure | undefined;
  const stop = () => {
    if (killTimer) return;
    killSessionDescendants(child.pid);
    killGroup(child, "SIGTERM");
    killTimer = setTimeout(() => {
      killGroup(child, "SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      if (pendingOutput) socket.destroy();
    }, KILL_GRACE_MS);
  };
  const fail = (reason: AgentStdioFailure) => { failure ??= reason; stop(); };
  const deadline = agentAuthorityDeadline(initialAuthority, options, () => fail("authority_expired"));
  socket.once("close", stop);
  child.stdin.on("error", () => { if (!killTimer) fail("stdin_failed"); });
  const exit = new Promise<{ code: number | null; signal?: number }>((resolve) => {
    child.once("error", () => { fail("spawn_failed"); resolve({ code: null }); });
    child.once("exit", (code, signal) => {
      stop();
      resolve({ code, ...(signal ? { signal: osConstants.signals[signal] } : {}) });
    });
  });

  // The byte limits bound one authority, so a long session gets a new allowance with each renewal.
  let inputBytes = 0;
  let outputBytes = 0;
  const readInput = async () => {
    let ended = false;
    for (;;) {
      const next = await lines.next();
      if (next.done) { stop(); return; }
      const parsed = AgentStdioInputSchema.parse(next.value);
      if (parsed.type === "renew_authority") {
        const accepted = !killTimer && deadline.renew(parsed.authority, parsed.signature);
        if (accepted) inputBytes = outputBytes = 0;
        await write(socket, frame({ type: "authority_renewal", operationId: parsed.authority.operationId, accepted }));
        continue;
      }
      if (parsed.type === "mcp_response") {
        relay?.answer(parsed);
        continue;
      }
      if (parsed.type === "model_head" || parsed.type === "model_data" || parsed.type === "model_end") {
        modelRelay?.answer(parsed);
        continue;
      }
      if (ended) throw new Error("stdin already closed");
      if (parsed.type === "eof") {
        ended = true;
        child.stdin.end();
        continue;
      }
      const data = Buffer.from(parsed.data, "base64");
      inputBytes += data.length;
      if (data.length > AGENT_STDIO_MAX_CHUNK || inputBytes > AGENT_STDIO_MAX_BYTES) throw new Error("stdin limit exceeded");
      try { await write(child.stdin, data); } catch { if (!killTimer) fail("stdin_failed"); return; }
    }
  };
  const pump = async (type: "stdout" | "stderr") => {
    for await (const value of child[type]) {
      const chunk = value as Buffer;
      outputBytes += chunk.length;
      if (outputBytes > AGENT_STDIO_MAX_BYTES) { fail("output_limit"); return; }
      for (let offset = 0; offset < chunk.length; offset += AGENT_STDIO_MAX_CHUNK) {
        pendingOutput += 1;
        try {
          await write(socket, frame({ type, data: chunk.subarray(offset, offset + AGENT_STDIO_MAX_CHUNK).toString("base64") }));
        } finally {
          pendingOutput -= 1;
        }
      }
    }
  };

  void readInput().catch(() => { if (!killTimer) fail("invalid_input"); });
  const outputFailed = () => fail("output_failed");
  const [termination] = await Promise.all([exit, pump("stdout").catch(outputFailed), pump("stderr").catch(outputFailed)]);
  deadline.close();
  clearTimeout(killTimer);
  socket.removeListener("close", stop);
  relay?.close();
  modelRelay?.close();
  killGroup(child, "SIGKILL");
  await killSession(child.pid);
  await cleanupLaunch?.().catch(() => {});
  const strays = options.strays();
  const clean = strays.length === 0;
  const result = { type: "exit", ...termination, clean, ...(failure ? { failure } : {}) };
  if (clean) {
    finish(socket, result);
    return;
  }
  options.onDirty?.();
  killStrayProcesses(strays);
  if (!socket.destroyed) await new Promise<void>((resolve) => {
    const deadline = setTimeout(() => socket.destroy(), KILL_GRACE_MS).unref();
    socket.once("close", () => { clearTimeout(deadline); resolve(); });
    finish(socket, result);
  });
}

/** A renewal has the same scope as the original session and must extend its live deadline. */
export function agentAuthorityDeadline(
  initial: SandboxAuthority,
  { checkAuthority, onAuthorized }: Pick<AgentStdioOptions, "checkAuthority" | "onAuthorized">,
  expire: () => void,
) {
  let expiresAt = initial.expiresAt;
  let closed = false;
  const arm = () => setTimeout(() => { closed = true; expire(); }, Math.max(1, expiresAt - Date.now()));
  let timer = arm();
  return {
    renew(authority: SandboxAuthority, signature: string): boolean {
      if (closed || Date.now() >= expiresAt || authority.expiresAt <= expiresAt ||
          authority.sessionId !== initial.sessionId || authority.userId !== initial.userId || authority.botId !== initial.botId || authority.runId !== initial.runId ||
          authority.generation !== initial.generation || authority.fence !== initial.fence ||
          !checkAuthority(authority, signature) || Date.now() >= expiresAt) return false;
      clearTimeout(timer);
      expiresAt = authority.expiresAt;
      timer = arm();
      onAuthorized?.(authority);
      return true;
    },
    close() { closed = true; clearTimeout(timer); },
  };
}
