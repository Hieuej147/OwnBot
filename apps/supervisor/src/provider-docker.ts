import { createLocalProviderHomeStore, type ProviderHomeStore } from "./provider-home-store.ts";
import type { PersonalProviderHome } from "../../../packages/contracts/src/personal-providers.ts";
import { computerOwnerKey } from "../../../packages/contracts/src/sandbox-supervisor.node.ts";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import type { Duplex } from "node:stream";
import Docker from "dockerode";
import { SANDBOX_EGRESS_PROXY_URL } from "../../../packages/contracts/src/sandbox.ts";
import { OwnerSubscriptionProviderSchema } from "../../../packages/contracts/src/providers.ts";
import { ProviderModelsSchema } from "../../../packages/contracts/src/provider-settings.ts";
import type { ComputerService } from "./computers.ts";
import type { DockerEngine } from "./engine.ts";
import { planProviderConfigMounts } from "./provider-config.ts";
import { withVerifiedProviderArchive } from "./provider-install.ts";
import { PROVIDER_HOME, PROVIDER_RUNTIME, TEAM_LOGIN_SUBPATH, providerVolumeLabels, providerVolumeNames } from "./provider-lock.ts";
import { ProviderRefusal, type ProviderStorage } from "./providers.ts";
import type { InstallStage } from "./provider-update-state.ts";
import { CHECK_READ_ONLY_MOUNTS, ensureReadOnlyVolumes, readOnlyMountChecks, type ReadOnlyMount } from "./read-only-volumes.ts";
import { emptySkillSnapshot } from "./skills.ts";
import { labelsMatch, ownerLabels, resourceNames, type SupervisorConfig } from "./spec.ts";

type Release = Parameters<ProviderStorage["install"]>[0];
const VERIFIED = `${PROVIDER_RUNTIME}/.ownbot-verified`;
const KEY = `${PROVIDER_HOME}/.ownbot-api-key`;
// A read-only subdirectory mount observes atomic rotation and removal without pinning an old file.
// The Private path and the projected name refer to the same inode. All names are fixed.
export const TEAM_LOGIN_COMMAND = String.raw`
umask 077
home=$1
mode=$2
key="$home/.ownbot-api-key"
projection="$home/$3"
exec 9< "$home"
flock -x -w 10 9
test ! -L "$projection"
if [ "$mode" = disconnect ]; then
  find "$home" -mindepth 1 ! -path "$projection" -delete
  exit
fi
if [ "$mode" = prepare ]; then mkdir -p "$projection"; fi
if [ -e "$projection" ]; then
  test -d "$projection"
  unexpected=$(find "$projection" -mindepth 1 -maxdepth 1 ! -name .ownbot-api-key -print -quit)
  test -z "$unexpected"
fi
temp=$(mktemp -d "$home/.ownbot-key.XXXXXX")
trap 'rm -rf -- "$temp"' EXIT
if [ "$mode" = replace ]; then
  cat > "$temp/key"
  mv -T "$temp/key" "$key"
  if [ ! -d "$projection" ]; then exit 0; fi
fi
test ! -L "$key"
if [ ! -e "$key" ]; then exit 3; fi
test -f "$key"
test -s "$key"
if [ ! -L "$projection/.ownbot-api-key" ] && [ "$key" -ef "$projection/.ownbot-api-key" ]; then exit 0; fi
ln -- "$key" "$temp/link"
mv -T "$temp/link" "$projection/.ownbot-api-key"
`;
/** Unpacks the verified input: $1 runtime, $2 strip, $3 CLI, $4 format, $5 verification marker. */
export const INSTALL_RUNTIME = 'find "$1" -mindepth 1 -delete; if [ "$4" = binary ]; then cat > "$3"; chmod 0755 "$3"; '
  + 'else tar -xzf - --no-same-owner --strip-components="$2" -C "$1"; fi; rm -f "$5"; test -x "$3"';
/** Python install steps ($1 runtime): CPython into python/, the source into app/, a wheel into site-packages/. */
export const PYTHON_BEGIN = 'find "$1" -mindepth 1 -delete; mkdir -p "$1/python" "$1/app" "$1/site-packages" "$1/bin"; '
  + 'tar -xzf - --no-same-owner --strip-components=1 -C "$1/python"; test -x "$1/python/bin/python3"';
export const PYTHON_SOURCE = 'tar -xzf - --no-same-owner --strip-components=1 -C "$1/app"';
export const PYTHON_WHEEL = '"$1/python/bin/python3" -I -B -c "import io, sys, zipfile; zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())).extractall(sys.argv[1])" "$1/site-packages"';
/** Writes the launcher ($2, text $3) and marks the Python application as managed. */
export const PYTHON_FINISH = 'printf "%s" "$3" > "$2"; chmod 0755 "$2"; printf docker > "$1/app/.install_method"';
/** The launcher of a Python application: isolated mode, its wheels as a site dir, its source first on the path. */
export function pythonLauncher(runtime: string, module: string, name: string): string {
  const code = `import site, sys; site.addsitedir(sys.argv[1]); sys.path.insert(0, sys.argv[2]); sys.argv = ["${name}", *sys.argv[3:]]; from ${module} import main; sys.exit(main())`;
  return `#!/bin/sh
exec "${runtime}/python/bin/python3" -I -B -c '${code}' "${runtime}/site-packages" "${runtime}/app" "$@"
`;
}
/** Signed in without a status command: a key ($1), or anything of the CLI's own in the home volume ($2). */
export const HOME_SIGNED_IN = 'test -s "$1" || find "$2" -mindepth 1 -maxdepth 1 ! -name ".ownbot-*" -print -quit | grep -q .';
/** The ACP sign-in program of the agent computer image (apps/agent-computer/src/acp-sign-in.ts). */
const ACP_SIGN_IN = "/opt/ownbot/apps/agent-computer/src/acp-sign-in.ts";
/** The Muse device-code sign-in program of the image (apps/agent-computer/src/msp-sign-in.ts). */
const MSP_SIGN_IN = "/opt/ownbot/apps/agent-computer/src/msp-sign-in.ts";
/**
 * The `/bin/sh` arguments that check a provider home: exit 0 when signed in, or with `json`, signed in
 * when the output is a non-empty JSON array (statusJsonSignedIn). A saved key always counts.
 */
export function providerStatusCommand(release: Release): { args: string[]; json: boolean } {
  const entry = `${PROVIDER_RUNTIME}/${release.entry}`;
  if (release.statusJson) {
    // A saved key counts as connected too: disconnect removes both, so it must stay reachable.
    return { json: true, args: ["-c", 'if test -s "$1"; then echo \'["key"]\'; exit 0; fi; shift; exec "$@"', "ownbot", KEY, entry, ...release.statusJson] };
  }
  return { json: false, args: release.signedInFile
    ? ["-c", 'test -s "$1" || test -s "$2"', "ownbot", KEY, release.signedInFile]
    : release.status
    ? ["-c", 'test -s "$1" || { shift; exec "$@"; }', "ownbot", KEY, entry, ...release.status]
    // Muse writes its home at every start: its host says whether an account is signed in (account/read).
    : release.mspSignIn
    ? ["-c", 'test -s "$1" || { shift; exec "$@"; }', "ownbot", KEY, "node", "--disable-warning=ExperimentalWarning", MSP_SIGN_IN, "--status", entry]
    // No status command: signed in once the CLI left anything of its own in the home volume.
    : ["-c", HOME_SIGNED_IN, "ownbot", KEY, PROVIDER_HOME] };
}

export function providerLoginCommand(release: Release): string[] | undefined {
  const entry = `${PROVIDER_RUNTIME}/${release.entry}`;
  if (release.login) return [entry, ...release.login];
  if (release.acpSignIn) return ["/usr/local/bin/node", "--disable-warning=ExperimentalWarning", ACP_SIGN_IN, release.acpSignIn.methodId, entry, ...release.acpSignIn.args];
  if (release.mspSignIn) return ["/usr/local/bin/node", "--disable-warning=ExperimentalWarning", MSP_SIGN_IN, entry];
}
/** How long a sign-in may wait for the user (ten minutes, within the device code's lifetime). */
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const LIST_MODELS = "/opt/ownbot/apps/agent-computer/src/list-models.ts";
const PROXY_ENV = [...["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"].map((key) => `${key}=${SANDBOX_EGRESS_PROXY_URL}`), "NO_PROXY=", "no_proxy="];
export const STATUS_JSON_MAX_BYTES = 128 * 1024;

/** A status JSON command is signed in only when it prints a bounded, non-empty JSON array. */
export function statusJsonSignedIn(output: string): boolean {
  if (Buffer.byteLength(output, "utf8") > STATUS_JSON_MAX_BYTES) return false;
  try {
    const value: unknown = JSON.parse(output);
    return Array.isArray(value) && value.length > 0;
  } catch {
    return false;
  }
}

function mountFlags(mounts: readonly ReadOnlyMount[]) {
  return mounts.flatMap(({ Source, Target, VolumeOptions }) => ["--mount",
    `type=volume,src=${Source},dst=${Target},readonly,volume-nocopy${VolumeOptions.Subpath ? `,volume-subpath=${VolumeOptions.Subpath}` : ""}`]);
}

function checkMountsBefore(args: string[], mounts: readonly ReadOnlyMount[]): string[] {
  return mounts.length ? ["-ec", '/usr/local/bin/node -e "$1" "$2"; shift 2; exec /bin/sh "$@"', "ownbot",
    CHECK_READ_ONLY_MOUNTS, readOnlyMountChecks(mounts), ...args] : args;
}

export function createDockerProviderStorage(config: SupervisorConfig, engine: DockerEngine, computers: ComputerService, docker = new Docker(), homes: ProviderHomeStore = createLocalProviderHomeStore(config.deployment, engine)): ProviderStorage & { personalReady(release: Release, volume: string): Promise<boolean>; personalSetKey(release: Release, volume: string, key: string): Promise<void>; personalModels(release: Release, home: PersonalProviderHome): ReturnType<ProviderStorage["models"]>; discard(release: Release): Promise<void>; prepareTeamLogin(release: Release): Promise<boolean> } {
  const names = (release: Release) => providerVolumeNames(config.deployment, release);
  const env = (release: Release) => [`HOME=${PROVIDER_HOME}`, ...release.home];
  const cli = (release: Release) => `${PROVIDER_RUNTIME}/${release.entry}`;
  const arch = process.arch === "x64" || process.arch === "arm64" ? process.arch : null;

  // Status stays offline. It shares the account home, so it needs the same protected home
  // settings as account login and model discovery, which already use the computer service.
  async function withStatusMounts<T>(release: Release, run: (mounts: readonly ReadOnlyMount[]) => Promise<T>, home = names(release).home): Promise<T> {
    const botId = crypto.randomUUID();
    const owner = createHash("sha256").update(botId).digest("hex");
    const plan = planProviderConfigMounts(config, owner, botId, release, false);
    if (!plan.mounts.length) return run([]);
    try {
      await ensureReadOnlyVolumes(engine, config.image, `ownbot-${config.deployment}-provider-check-${botId}`,
        ownerLabels(config, owner, botId, "provider-config"), plan, home);
    } catch {
      throw new ProviderRefusal("failed");
    }
    try {
      return await run(plan.mounts);
    } finally {
      await Promise.allSettled(plan.volumes.map(({ name }) => engine.removeVolume(name)));
    }
  }

  function accountComputer(release: Release, home?: PersonalProviderHome) {
    const hash = createHash("sha256").update(`ownbot.provider-login|${config.deployment}|${release.id}${home ? `|${home.homeRef}` : ""}`).digest("hex");
    const botId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    const scope = { ownerKey: home ? computerOwnerKey(config.deployment, home.userId, botId) : hash, generation: 1, fence: 1 };
    const remove = () => {
      const stopped = computers.stop(botId, scope);
      if (!home) return stopped.catch(() => {});
      return stopped.then(async () => {
        const resources = resourceNames(config, botId);
        for (const [name, kind] of [[resources.volume, "workspace"], [resources.browserProfile, "browser-profile"]] as const) {
          const found = await engine.inspectVolume(name);
          if (found && labelsMatch(found.labels, ownerLabels(config, scope.ownerKey, botId, kind))) await engine.removeVolume(name);
        }
      });
    };
    return {
      remove,
      async ensure(desktop = true) {
        await remove();
        const skills = emptySkillSnapshot(release.id);
        const ref = await computers.ensure(botId, {
          ...scope, profile: "agent", agentProvider: release.id, agentVersion: release.version,
          ...(home ? { personalProviderHome: home } : {}),
          egress: { revision: 1, hosts: [...release.hosts] }, ...(skills ? { skills } : {}),
        }, { desktop });
        return docker.getContainer(ref.providerRef);
      },
    };
  }

  async function volume(release: Release, kind: "home" | "runtime", create: boolean): Promise<boolean> {
    if (kind === "home") {
      try {
        return (await homes.resolveOwner(release.id, create)) !== undefined;
      } catch {
        throw new ProviderRefusal("conflict");
      }
    }
    const name = names(release)[kind];
    const labels = providerVolumeLabels(config.deployment, release.id, kind);
    let found = await engine.inspectVolume(name);
    if (!found && create) {
      await engine.createVolume(name, labels);
      found = await engine.inspectVolume(name);
    }
    if (!found) return false;
    if (!labelsMatch(found.labels, labels)) throw new ProviderRefusal("conflict");
    return true;
  }

  function offline(release: Release, args: string[], settings: { root?: boolean; install?: string; key?: string; writable?: boolean; scratch?: boolean; home?: string; protectedMounts?: readonly ReadOnlyMount[] } = {}): Promise<number> {
    const volumes = names(release);
    // An install step writes the runtime volume and never sees the home volume.
    const installing = Boolean(settings.install || settings.writable);
    const scratch = installing || settings.scratch;
    const protectedMounts = settings.protectedMounts ?? [];
    const container = `ownbot-${config.deployment}-provider-op-${crypto.randomUUID()}`;
    const mounts = [
      "--mount", `type=volume,src=${volumes.runtime},dst=${PROVIDER_RUNTIME}${installing ? "" : ",readonly"}`,
      ...(scratch ? [] : ["--mount", `type=volume,src=${settings.home ?? volumes.home},dst=${PROVIDER_HOME}`]),
      ...mountFlags(protectedMounts),
    ];
    const command = [
      "--host=unix:///var/run/docker.sock", "run", "--name", container, "--rm", "--pull=never", "--network=none", "--read-only",
      "--cap-drop=ALL", "--security-opt=no-new-privileges:true", "--pids-limit=64", "--memory=2g",
      "--memory-swap=2g", "--cpus=2", "--log-driver=none", "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=128m",
      "--workdir=/tmp", "--user", settings.root ? "0:0" : "1000:1000", "--entrypoint=/bin/sh", ...mounts,
      ...(scratch ? ["--env", "HOME=/tmp"] : env(release).flatMap((value) => ["--env", value])),
      "-i", config.image, ...checkMountsBefore(args, protectedMounts),
    ];
    return new Promise((resolve, reject) => {
      const child = spawn("docker", command, {
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", DOCKER_CONFIG: "/nonexistent" },
        stdio: ["pipe", "ignore", "ignore"],
      });
      const timeout = setTimeout(() => {
        void engine.removeContainer(container).catch(() => {}).finally(() => child.kill());
      }, 45_000);
      child.stdin.on("error", () => {});
      if (settings.install) {
        const archive = createReadStream(settings.install);
        archive.on("error", () => { child.stdin.destroy(); child.kill(); });
        child.once("close", () => archive.destroy());
        archive.pipe(child.stdin);
      } else {
        child.stdin.end(settings.key);
      }
      child.once("error", () => { clearTimeout(timeout); reject(new ProviderRefusal("unavailable")); });
      child.once("close", (code) => { clearTimeout(timeout); resolve(code ?? 1); });
    });
  }

  /** Runs a local CLI status command without allowing its account details to leave the supervisor. */
  function offlineOutput(release: Release, args: string[], protectedMounts: readonly ReadOnlyMount[], scope?: { home: string | null; workspace?: string }): Promise<string | undefined> {
    const volumes = names(release);
    const container = `ownbot-${config.deployment}-provider-status-${crypto.randomUUID()}`;
    const command = [
      "--host=unix:///var/run/docker.sock", "run", "--name", container, "--rm", "--pull=never", "--network=none", "--read-only",
      "--cap-drop=ALL", "--security-opt=no-new-privileges:true", "--pids-limit=64", "--memory=2g",
      "--memory-swap=2g", "--cpus=2", "--log-driver=none", "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=128m",
      `--workdir=${scope?.workspace ? "/workspace" : "/tmp"}`, "--user", "1000:1000", "--entrypoint=/bin/sh",
      "--mount", `type=volume,src=${volumes.runtime},dst=${PROVIDER_RUNTIME},readonly`,
      ...(scope?.home === null
        ? [`--tmpfs=${PROVIDER_HOME}:rw,nosuid,nodev,noexec,uid=1000,gid=1000,mode=0700,size=128m`]
        : ["--mount", `type=volume,src=${scope?.home ?? volumes.home},dst=${PROVIDER_HOME}`]),
      ...(scope?.workspace ? ["--mount", `type=volume,src=${scope.workspace},dst=/workspace`] : []),
      ...mountFlags(protectedMounts),
      ...env(release).flatMap((value) => ["--env", value]),
      "-i", config.image, ...checkMountsBefore(args, protectedMounts),
    ];
    return new Promise((resolve) => {
      const child = spawn("docker", command, {
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", DOCKER_CONFIG: "/nonexistent" },
        stdio: ["pipe", "pipe", "ignore"],
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let stopped: Promise<void> | undefined;
      const stop = () => stopped ??= engine.removeContainer(container).catch(() => {}).finally(() => { child.kill(); });
      const timeout = setTimeout(stop, 45_000);
      child.stdin.on("error", () => {});
      child.stdin.end();
      child.stdout.on("data", (data: Buffer) => {
        bytes += data.length;
        if (bytes > STATUS_JSON_MAX_BYTES) {
          void stop();
          return;
        }
        chunks.push(data);
      });
      child.once("error", () => { clearTimeout(timeout); resolve(undefined); });
      child.once("close", (code) => {
        clearTimeout(timeout);
        if (stopped) void stopped.then(() => resolve(undefined));
        else resolve(code === 0 ? Buffer.concat(chunks).toString("utf8") : undefined);
      });
    });
  }

  /** One step of a Python install, fed one verified file; a failed step fails the install. */
  async function pythonStep(release: Release, artifact: Release["artifacts"]["x64"], script: string, args: string[]): Promise<void> {
    await withVerifiedProviderArchive(artifact, async (file) => {
      if (await offline(release, ["-ec", script, "ownbot", PROVIDER_RUNTIME, ...args], { install: file, root: true }) !== 0) {
        throw new ProviderRefusal("failed");
      }
    });
  }

  async function installPython(release: Release, python: NonNullable<Release["python"]>, machine: "x64" | "arm64"): Promise<void> {
    await pythonStep(release, release.artifacts[machine], PYTHON_BEGIN, []);
    await pythonStep(release, python.source, PYTHON_SOURCE, []);
    for (const wheel of python.wheels[machine]) await pythonStep(release, wheel, PYTHON_WHEEL, []);
    const launcher = pythonLauncher(PROVIDER_RUNTIME, python.module, release.id);
    if (await offline(release, ["-ec", PYTHON_FINISH, "ownbot", PROVIDER_RUNTIME, cli(release), launcher], { root: true, writable: true }) !== 0
      || await offline(release, ["-c", 'exec "$@"', "ownbot", cli(release), ...python.check], { scratch: true }) !== 0) {
      throw new ProviderRefusal("failed");
    }
  }

  function artifactStamp(release: Release, machine: "x64" | "arm64") {
    const artifacts = [release.artifacts[machine], ...(release.python ? [release.python.source, ...release.python.wheels[machine]] : [])];
    return createHash("sha256").update(JSON.stringify(artifacts.map(({ sha256, sha512 }) => sha512 ?? sha256))).digest("hex");
  }

  async function installed(release: Release, allowLegacy = true): Promise<boolean> {
    if (!arch || !await volume(release, "runtime", false) || !await volume(release, "home", false)) return false;
    const verify = 'test -x "$1" && test -f "$2" && test ! -L "$2" && '
      + '{ grep -Fxq "$3" "$2" || { test "$4" = yes && test ! -s "$2"; }; }';
    return await offline(release, ["-c", verify, "ownbot", cli(release), VERIFIED, artifactStamp(release, arch), allowLegacy ? "yes" : "no"], { scratch: true }) === 0;
  }

  async function probeRelease(release: Release, stage: (stage: InstallStage) => void, full: boolean) {
    stage("isolation");
    const botId = crypto.randomUUID();
    const owner = createHash("sha256").update(botId).digest("hex");
    const prefix = `ownbot-${config.deployment}-provider-probe-${botId}`;
    const probe = { home: `${prefix}-home`, workspace: `${prefix}-work` };
    const plan = planProviderConfigMounts(config, owner, botId, release);
    const labels = ownerLabels(config, owner, botId, "provider-config");
    const entry = cli(release);
    const script = readFileSync(new URL("../scripts/probe-provider-config.mjs", import.meta.url), "utf8");
    async function inspect(mode: "isolation" | "protocol") {
      const output = await offlineOutput(release, ["-c", 'exec "$@"', "ownbot", "node", "--input-type=module", "-e", script,
        JSON.stringify({ mode, protocol: release.catalog.protocol, id: release.id, entry, args: release.catalog.args, environment: env(release) }),
      ], plan.mounts, probe);
      return output === undefined ? { failed: "initialize" } : JSON.parse(output);
    }
    try {
      await engine.createVolume(probe.home, labels);
      await engine.createVolume(probe.workspace, labels);
      if (plan.mounts.length) await ensureReadOnlyVolumes(engine, config.image, prefix, labels, plan, probe.home, probe.workspace);
      stage("version");
      const version = await offlineOutput(release, ["-c", 'exec "$1" --version', "ownbot", entry], plan.mounts, probe);
      if (!version?.trim() || (!release.skipVersionCheck
        // Some CLIs print "name v1.2.3": a word boundary alone would not match after the "v".
        && ![...version.matchAll(/(?<![\w.])v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/g)].some(([, found]) => found === release.version))) throw new ProviderRefusal("failed");
      if (!full) return;
      const isolationProbe = release.isolation.probe;
      if (isolationProbe) {
        stage("isolation");
        const result = await inspect("isolation");
        const safe = isolationProbe === "codex-config"
          ? Array.isArray(result.mcpServers) && result.mcpServers.length === 0 && result.approvalPolicy !== "never"
            && ["hooks", "plugins", "apps"].every((key) => result.features?.[key] === false)
          : isolationProbe === "opencode-permissions"
            ? ["shell", "edit"].every((action) => result.permissions?.some((item: { action: string; resource: string; effect: string }) =>
              item.action === action && item.resource === "*" && item.effect === "ask"))
              && result.permissions.every((item: { effect: string }) => item.effect !== "allow") && result.mcpServers?.length === 0
            : result.sessionCreated && !result.stateConfigChanged && !/auto|accept.edits|always.proceed|bypass/i.test([
              result.mode, ...(result.configModes ?? []).map((mode: { currentValue?: string }) => mode.currentValue),
            ].join(" "));
        if (!safe) throw new ProviderRefusal("failed");
      }
      stage("initialize");
      if (release.catalog.protocol === "claude") {
        // Claude's stream-json initialize control response carries its SDK model catalog.
        const output = await offlineOutput(release, ["-c", 'exec "$@"', "ownbot", "node", "--disable-warning=ExperimentalWarning",
          LIST_MODELS, release.catalog.protocol, entry, ...release.catalog.args], plan.mounts, probe);
        if (output === undefined) throw new ProviderRefusal("failed");
        stage("session");
        const result = ProviderModelsSchema.safeParse(JSON.parse(output));
        if (!result.success || !result.data.models.length) throw new ProviderRefusal("failed");
      } else {
        const result = await inspect("protocol");
        if (result.failed === "initialize") throw new ProviderRefusal("failed");
        stage("session");
        if (result.sessionCreated !== true) throw new ProviderRefusal("failed");
      }
    } finally {
      await Promise.allSettled([probe.home, probe.workspace, ...plan.volumes.map(({ name }) => name)].map((name) => engine.removeVolume(name)));
    }
  }

  async function models(release: Release, home?: PersonalProviderHome) {
    const account = accountComputer(release, home);
    try {
      const { protocol, args, headless, settleMs } = release.catalog;
      const container = await account.ensure(!home && !headless);
      const command = await container.exec({
        Cmd: ["/usr/bin/timeout", "--kill-after=2s", "60s", "/usr/local/bin/node", "--disable-warning=ExperimentalWarning", LIST_MODELS, protocol, cli(release), ...args],
        WorkingDir: "/opt/ownbot",
        Env: [...env(release), ...PROXY_ENV, ...(settleMs === undefined ? [] : [`OWNBOT_MODEL_CATALOG_SETTLE_MS=${settleMs}`])],
        AttachStdout: true, AttachStderr: false, AttachStdin: false, Tty: true,
      });
      const stream = await command.start({ hijack: true, stdin: false, Tty: true }) as Duplex;
      const timer = setTimeout(() => stream.destroy(new ProviderRefusal("failed")), 60_000);
      try {
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const data of stream) {
          const chunk = Buffer.from(data);
          bytes += chunk.length;
          if (bytes > 2 * 1024 * 1024) throw new ProviderRefusal("failed");
          chunks.push(chunk);
        }
        if ((await command.inspect()).ExitCode !== 0) throw new ProviderRefusal("failed");
        return ProviderModelsSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } finally {
        clearTimeout(timer);
        stream.destroy();
      }
    } catch {
      throw new ProviderRefusal("failed");
    } finally {
      await account.remove();
    }
  }

  async function ready(release: Release, home?: string) {
    const { args: statusArgs, json } = providerStatusCommand(release);
    if (json) {
      const output = await withStatusMounts(release, (mounts) => offlineOutput(release, statusArgs, mounts, home ? { home } : undefined), home);
      return output !== undefined && statusJsonSignedIn(output);
    }
    return (release.status
      ? await withStatusMounts(release, (protectedMounts) => offline(release, statusArgs, { protectedMounts, home }), home)
      : await offline(release, statusArgs, { home })) === 0;
  }

  async function setKey(release: Release, key: string, home?: string) {
    if (release.teamKeyOnly && !home) {
      if (await offline(release, ["-ec", TEAM_LOGIN_COMMAND, "ownbot", PROVIDER_HOME, "replace", TEAM_LOGIN_SUBPATH], { key }) !== 0) throw new ProviderRefusal("failed");
      return;
    }
    if (await offline(release, ["-ec", 'umask 077; file=$(mktemp "$1/.key.XXXXXX"); cat > "$file"; mv -T "$file" "$2"', "ownbot", PROVIDER_HOME, KEY], { key, home }) !== 0) {
      throw new ProviderRefusal("failed");
    }
  }

  return {
    installed,
    personalReady: ready,
    async prepareTeamLogin(release) {
      const code = await offline(release, ["-ec", TEAM_LOGIN_COMMAND, "ownbot", PROVIDER_HOME, "prepare", TEAM_LOGIN_SUBPATH]);
      if (code === 3) return false;
      if (code !== 0) throw new ProviderRefusal("failed");
      return true;
    },
    async discard(release) {
      if (await volume(release, "runtime", false)) await engine.removeVolume(names(release).runtime);
    },
    ready,
    async install(release, stage = () => {}, probe = false) {
      if (!arch) throw new ProviderRefusal("unavailable");
      if (await installed(release, !probe)) {
        if (probe) await probeRelease(release, stage, true);
        return;
      }
      // Never overwrite a volume used by a running computer. Docker refuses to remove a mounted volume.
      if (await volume(release, "runtime", false)) await engine.removeVolume(names(release).runtime);
      await volume(release, "runtime", true);
      await volume(release, "home", true);
      if (release.python) {
        stage("install");
        await installPython(release, release.python, arch);
      } else {
        stage("download");
        await withVerifiedProviderArchive(release.artifacts[arch], async (file) => {
          stage("install");
          // Only a hash-verified archive enters this offline installer.
          const result = await offline(release, ["-ec", INSTALL_RUNTIME,
            "ownbot", PROVIDER_RUNTIME, String(release.strip), cli(release), release.format ?? "archive", VERIFIED,
          ], { install: file, root: true });
          if (result !== 0) throw new ProviderRefusal("failed");
        }, () => stage("verify"));
      }
      if (probe || !release.skipVersionCheck) await probeRelease(release, stage, probe);
      stage("activate");
      const seal = 'rm -f "$1" "$1.tmp"; printf "%s\\n" "$2" > "$1.tmp"; mv -T "$1.tmp" "$1"';
      if (await offline(release, ["-ec", seal, "ownbot", VERIFIED, artifactStamp(release, arch)], { root: true, writable: true }) !== 0) {
        throw new ProviderRefusal("failed");
      }
    },
    async connect(release) {
      const login = providerLoginCommand(release);
      if (!login) throw new ProviderRefusal("unavailable");
      const account = accountComputer(release);
      let stopped: Promise<void> | undefined;
      const stop = () => stopped ??= account.remove();
      try {
        const container = await account.ensure();
        const command = await container.exec({
          // Account helpers and their children start outside the writable workspace.
          Cmd: ["/usr/bin/timeout", "--kill-after=2s", `${LOGIN_TIMEOUT_MS / 1000}s`, ...login], WorkingDir: "/opt/ownbot",
          Env: [...env(release), ...(release.loginEnv ?? []), ...PROXY_ENV],
          AttachStdout: true, AttachStderr: true, AttachStdin: true, Tty: true,
        });
        const stream = await command.start({ hijack: true, stdin: true, Tty: true }) as Duplex;
        const timer = setTimeout(() => { stream.destroy(); void stop(); }, LOGIN_TIMEOUT_MS);
        const completed = new Promise<number>((resolve) => {
          stream.once("close", () => {
            clearTimeout(timer);
            void command.inspect().then((state) => state.ExitCode ?? 1, () => 1).finally(stop).then(resolve);
          });
          stream.on("error", () => stream.destroy());
        });
        return {
          output: stream,
          completed,
          write: (code) => new Promise<void>((resolve, reject) => stream.write(`${code}\r`, (error) => error ? reject(new ProviderRefusal("failed")) : resolve())),
          async stop() { stream.destroy(); await stop(); },
        };
      } catch {
        await stop();
        throw new ProviderRefusal("failed");
      }
    },
    async models(release, offline = false) {
      if (offline) {
        if (release.id !== "claude") throw new ProviderRefusal("unavailable");
        const { protocol, args } = release.catalog;
        const output = await offlineOutput(release, ["-c", 'exec "$@"', "ownbot", "node", "--disable-warning=ExperimentalWarning",
          LIST_MODELS, protocol, cli(release), ...args], [], { home: null });
        if (output === undefined) throw new ProviderRefusal("failed");
        const parsed = ProviderModelsSchema.safeParse(JSON.parse(output));
        if (!parsed.success) throw new ProviderRefusal("failed");
        return parsed.data;
      }
      // Gateway-owned subscription catalogs must never start a CLI against the owner home.
      if (process.env.MODEL_GATEWAY_ENABLED === "true" && OwnerSubscriptionProviderSchema.safeParse(release.id).success) {
        throw new ProviderRefusal("unavailable");
      }
      return models(release);
    },
    personalModels: models,
    async disconnect(release) {
      if (release.teamKeyOnly) {
        if (await offline(release, ["-ec", TEAM_LOGIN_COMMAND, "ownbot", PROVIDER_HOME, "disconnect", TEAM_LOGIN_SUBPATH]) !== 0) throw new ProviderRefusal("failed");
        return;
      }
      if (await offline(release, ["-ec", 'find "$1" -mindepth 1 -delete', "ownbot", PROVIDER_HOME]) !== 0) {
        throw new ProviderRefusal("failed");
      }
    },
    setKey,
    personalSetKey: (release, home, key) => setKey(release, key, home),
  };
}
