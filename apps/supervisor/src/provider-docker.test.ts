import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import type Docker from "dockerode";
import { expect, test, vi } from "vitest";
import type { ComputerService } from "./computers.ts";
import type { DockerEngine } from "./engine.ts";
import { createDockerProviderStorage, HOME_SIGNED_IN, INSTALL_RUNTIME, PYTHON_BEGIN, PYTHON_FINISH, PYTHON_SOURCE, PYTHON_WHEEL, pythonLauncher, STATUS_JSON_MAX_BYTES, statusJsonSignedIn, TEAM_LOGIN_COMMAND } from "./provider-docker.ts";
import { planSkillMounts } from "./skills.ts";
import { claudeArtifactUrl, inspectProviderRelease, providerVolumeLabels, providerVolumeNames, TEAM_LOGIN_SUBPATH } from "./provider-lock.ts";
import { createProviderRuntimeCatalog } from "./provider-runtime-catalog.ts";
import { DEFAULT_LIMITS } from "./spec.ts";

vi.mock("node:child_process", async (load) => ({ ...await load<typeof import("node:child_process")>(), spawn: vi.fn() }));

const sh = (script: string, args: string[], input?: Buffer) => spawnSync("sh", ["-ec", script, "ownbot", ...args], { input }).status;
const fakeCli = (version: string) => Buffer.from(`#!/bin/sh\necho "fake-cli ${version}"\n`);

test("projects only the owner's key and preserves the mounted directory through rotation and disconnect", () => {
  const fixture = mkdtempSync(join(tmpdir(), "ownbot-team-login-"));
  const home = join(fixture, "home");
  mkdirSync(home);
  const privateKey = join(home, ".ownbot-api-key");
  const projection = join(home, TEAM_LOGIN_SUBPATH);
  const projectedKey = join(projection, ".ownbot-api-key");
  const run = (mode: string, input = "") => {
    const path = join(fixture, "input");
    writeFileSync(path, input);
    const fd = openSync(path, "r");
    try {
      return spawnSync("sh", ["-ec", TEAM_LOGIN_COMMAND, "ownbot", home, mode, TEAM_LOGIN_SUBPATH], { stdio: [fd, "pipe", "pipe"] }).status;
    } finally {
      closeSync(fd);
    }
  };
  try {
    writeFileSync(join(home, "history.jsonl"), "legacy state");
    expect(run("replace", "test-key-a")).toBe(0);
    expect(existsSync(projection)).toBe(false);
    expect(run("prepare")).toBe(0);
    expect(run("prepare")).toBe(0);
    expect(readdirSync(projection)).toEqual([".ownbot-api-key"]);
    expect(statSync(privateKey).ino).toBe(statSync(projectedKey).ino);
    const directory = statSync(projection).ino;
    expect(run("replace", "test-key-b")).toBe(0);
    expect(readFileSync(projectedKey, "utf8")).toBe("test-key-b");
    expect(statSync(privateKey).ino).toBe(statSync(projectedKey).ino);
    expect(run("disconnect")).toBe(0);
    expect(statSync(projection).ino).toBe(directory);
    expect(readdirSync(projection)).toEqual([]);
    expect(run("prepare")).toBe(3);
    symlinkSync(join(home, "history.jsonl"), privateKey);
    expect(run("prepare")).toBe(1);
    expect(readdirSync(projection)).toEqual([]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("unpacking a single-executable release leaves its runtime unverified", () => {
  const runtime = mkdtempSync(join(tmpdir(), "ownbot-runtime-"));
  writeFileSync(join(runtime, "stale"), "old");
  const cli = join(runtime, "grok");
  const marker = join(runtime, ".ownbot-verified");
  writeFileSync(marker, "old");
  expect(sh(INSTALL_RUNTIME, [runtime, "0", cli, "binary", marker], fakeCli("1.0.22"))).toBe(0);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(join(runtime, "stale"))).toBe(false);
  expect(spawnSync(cli, ["--version"]).stdout.toString()).toContain("1.0.22");
});

test("without a status command, the account is signed in by a key or by files the CLI left in its home", () => {
  const home = mkdtempSync(join(tmpdir(), "ownbot-home-"));
  const key = join(home, ".ownbot-api-key");
  mkdirSync(join(home, ".ownbot-opener"));
  writeFileSync(join(home, ".ownbot-opener", "page"), "https://example.test");
  expect(sh(HOME_SIGNED_IN, [key, home])).not.toBe(0);
  writeFileSync(key, "k");
  expect(sh(HOME_SIGNED_IN, [key, home])).toBe(0);
  writeFileSync(key, "");
  mkdirSync(join(home, ".vibe"));
  expect(sh(HOME_SIGNED_IN, [key, home])).toBe(0);
});

test("a JSON account status only trusts bounded non-empty arrays", () => {
  expect(statusJsonSignedIn("[]")).toBe(false);
  expect(statusJsonSignedIn('[{"integration":"opencode","label":"test"}]')).toBe(true);
  expect(statusJsonSignedIn("not json")).toBe(false);
  expect(statusJsonSignedIn(`[${" ".repeat(STATUS_JSON_MAX_BYTES)}]`)).toBe(false);
});

test("offline status verifies the shared home config before starting the CLI", async () => {
  const config = { deployment: "test", image: "computer", proxyImage: "proxy", egressDns: [], masterKey: "master", limits: DEFAULT_LIMITS };
  const release = inspectProviderRelease("opencode")!;
  const verify = vi.fn<DockerEngine["verifyReadOnlyVolumes"]>(async () => {});
  const remove = vi.fn<DockerEngine["removeVolume"]>(async () => {});
  const engine = { inspectVolume: async () => null, createVolume: async () => {}, removeVolume: remove, verifyReadOnlyVolumes: verify } as unknown as DockerEngine;
  const storage = createDockerProviderStorage(config, engine, {} as ComputerService, {} as Docker);
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  vi.mocked(spawn).mockImplementationOnce(() => {
    expect(verify).toHaveBeenCalledTimes(1);
    queueMicrotask(() => { child.stdout.end('[{"label":"test"}]'); child.emit("close", 0); });
    return child as unknown as ReturnType<typeof spawn>;
  });
  expect(await storage.ready(release)).toBe(true);
  const args = vi.mocked(spawn).mock.calls[0]?.[1];
  expect(args).toEqual(expect.arrayContaining(["--network=none", "OPENCODE_CONFIG_DIR=/opt/ownbot/opencode-config"]));
  expect(args).toEqual(expect.arrayContaining([expect.stringContaining("dst=/opt/ownbot/opencode-config,readonly,volume-nocopy")]));
  expect(args?.some((value) => value.includes("dst=/workspace"))).toBe(false);
  expect(remove).toHaveBeenCalledTimes(1);

  verify.mockRejectedValueOnce(new Error("bad snapshot"));
  await expect(storage.ready(release)).rejects.toMatchObject({ code: "failed" });
  expect(spawn).toHaveBeenCalledTimes(1);
});

test("the gateway Claude catalog mounts an empty home and runs offline", async () => {
  vi.stubEnv("MODEL_GATEWAY_ENABLED", "false");
  try {
    const config = { deployment: "test", image: "computer", proxyImage: "proxy", egressDns: [], masterKey: "master", limits: DEFAULT_LIMITS };
    const release = inspectProviderRelease("claude")!;
    const models = { models: [{ id: "sonnet", name: "Sonnet", efforts: ["high"] }] };
    const storage = createDockerProviderStorage(config, {} as DockerEngine, {} as ComputerService, {} as Docker);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    vi.mocked(spawn).mockImplementationOnce((_command, args) => {
      expect(args).toContain("--network=none");
      expect(args).toContainEqual(expect.stringContaining("--tmpfs=/opt/ownbot/provider-home:"));
      expect(args).toContain("/opt/ownbot/apps/agent-computer/src/list-models.ts");
      const { home, runtime } = providerVolumeNames(config.deployment, release);
      expect(args?.some((arg) => arg.includes(home))).toBe(false);
      expect(args).toContainEqual(expect.stringContaining(`src=${runtime},dst=/opt/ownbot/provider-runtime,readonly`));
      queueMicrotask(() => { child.stdout.end(JSON.stringify(models)); child.emit("close", 0); });
      return child as unknown as ReturnType<typeof spawn>;
    });
    await expect(storage.models(release, true)).resolves.toEqual(models);
  } finally {
    vi.unstubAllEnvs();
  }
});

test.each(["bad checksum", "failed probe", "success"])("a staged install seals a verified runtime only after its probe (%s)", async (outcome) => {
  const config = { deployment: "test", image: "computer", proxyImage: "proxy", egressDns: [], masterKey: "master", limits: DEFAULT_LIMITS };
  const pin = inspectProviderRelease("grok")!;
  const archive = fakeCli(pin.version);
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const artifact = { url: pin.artifacts.x64.url, sha256: outcome === "bad checksum" ? "0".repeat(64) : sha256 };
  const release = { ...pin, artifacts: { x64: artifact, arm64: artifact } };
  const names = providerVolumeNames(config.deployment, release);
  const volumes = new Map<string, Record<string, string>>();
  const engine = {
    inspectVolume: async (name: string) => volumes.has(name) ? { labels: volumes.get(name) } : null,
    createVolume: async (name: string, labels: Record<string, string>) => { volumes.set(name, labels); },
    removeVolume: async (name: string) => { volumes.delete(name); },
  } as unknown as DockerEngine;
  const storage = createDockerProviderStorage(config, engine, {} as ComputerService, {} as Docker);
  const stage = vi.fn();
  const commands: string[][] = [];
  vi.mocked(spawn).mockImplementation((_name, args) => {
    const command = args as string[];
    commands.push(command);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const output = command.includes('exec "$1" --version') ? pin.version
      : JSON.stringify({ sessionCreated: outcome === "success" });
    child.stdin.resume();
    child.stdin.on("finish", () => { child.stdout.end(output); child.emit("close", 0); });
    return child as unknown as ReturnType<typeof spawn>;
  });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(archive.toString())));
  try {
    const task = storage.install(release, stage, true);
    const sealed = () => commands.some((command) => command.some((argument) => argument.includes('mv -T "$1.tmp"')));
    if (outcome === "success") {
      await task;
      expect(stage.mock.calls.flat()).toEqual(["download", "verify", "install", "isolation", "version", "initialize", "session", "activate"]);
      expect(sealed()).toBe(true);
      expect(commands.at(-1)?.at(-1)).toBe(createHash("sha256").update(JSON.stringify([sha256])).digest("hex"));
      expect(volumes.get(names.runtime)).toEqual(providerVolumeLabels(config.deployment, pin.id, "runtime"));
    } else {
      await expect(task).rejects.toThrow(outcome === "bad checksum" ? "checksum mismatch" : "failed");
      expect(sealed()).toBe(false);
      if (outcome === "bad checksum") expect(commands).toEqual([]);
      else expect(stage.mock.lastCall).toEqual(["session"]);
    }
    expect(commands.every((command) => command.includes("--network=none") && command.includes("--log-driver=none")
      && command.every((argument) => !argument.includes(`src=${names.home},`)))).toBe(true);
  } finally {
    vi.mocked(spawn).mockReset();
    vi.unstubAllGlobals();
  }
});

test.each([
  ["integrity mismatch", "verify"], ["initialize failed", "initialize"], ["no models", "session"],
  ["another version", "version"], ["v-prefixed version", undefined], ["success", undefined],
] as const)("a Claude update must verify npm integrity and list models before activation (%s)", async (outcome, failedStage) => {
  const config = { deployment: "test", image: "computer", proxyImage: "proxy", egressDns: [], masterKey: "master", limits: DEFAULT_LIMITS };
  const pin = inspectProviderRelease("claude")!;
  const archive = "Claude archive fixture";
  const sha512 = outcome === "integrity mismatch" ? "0".repeat(128) : createHash("sha512").update(archive).digest("hex");
  const release = { ...pin, version: "2.5.17", artifacts: {
    x64: { url: claudeArtifactUrl("x64", "0.4.42"), sha512 }, arm64: { url: claudeArtifactUrl("arm64", "0.4.42"), sha512 },
  } };
  const installed = providerVolumeNames(config.deployment, pin);
  const staged = providerVolumeNames(config.deployment, release);
  const volumes = new Map<string, Record<string, string>>([
    [installed.home, providerVolumeLabels(config.deployment, pin.id, "home")],
    [installed.runtime, providerVolumeLabels(config.deployment, pin.id, "runtime")],
  ]);
  const engine = {
    inspectVolume: async (name: string) => volumes.has(name) ? { labels: volumes.get(name) } : null,
    createVolume: async (name: string, labels: Record<string, string>) => { volumes.set(name, labels); },
    removeVolume: async (name: string) => { volumes.delete(name); },
  } as unknown as DockerEngine;
  const storage = createDockerProviderStorage(config, engine, {} as ComputerService, {} as Docker);
  const runtime = createProviderRuntimeCatalog(storage.installed, [pin], { discard: storage.discard });
  const listModels = "/opt/ownbot/apps/agent-computer/src/list-models.ts";
  vi.mocked(spawn).mockImplementation((_name, args) => {
    const command = args as string[];
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const modelProbe = command.includes(listModels);
    const output = command.includes('exec "$1" --version')
      ? outcome === "another version" ? "claude v12.5.17" : outcome === "v-prefixed version" ? `claude v${release.version}` : release.version
      : modelProbe ? JSON.stringify({ models: failedStage === undefined ? [{ id: "sonnet", name: "Sonnet", efforts: [] }] : [] }) : "";
    child.stdin.resume();
    child.stdin.on("finish", () => { child.stdout.end(output); child.emit("close", modelProbe && outcome === "initialize failed" ? 1 : 0); });
    return child as unknown as ReturnType<typeof spawn>;
  });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(archive)));
  try {
    const ok = failedStage === undefined;
    expect(await runtime.install(release, pin, (stage) => storage.install(release, stage, true))).toBe(ok);
    const state = await runtime.state(pin.id);
    expect(state.active).toEqual(ok ? release : pin);
    expect(state.installTask).toEqual(failedStage ? { stage: failedStage, failed: true } : undefined);
    expect(volumes.has(staged.runtime)).toBe(ok);
    const commands = vi.mocked(spawn).mock.calls.map(([, args]) => args as string[]);
    expect(commands.some((command) => command.some((arg) => arg.includes('mv -T "$1.tmp"')))).toBe(ok);
    const probe = commands.find((command) => command.includes(listModels));
    if (failedStage === "verify" || failedStage === "version") {
      expect(probe).toBeUndefined();
    } else {
      expect(probe).toEqual(expect.arrayContaining([
        "--network=none", "--setting-sources=", "--strict-mcp-config", "--input-format", "--output-format", "stream-json",
        "DISABLE_AUTOUPDATER=1", "DISABLE_TELEMETRY=1", "DISABLE_ERROR_REPORTING=1", "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1",
        expect.stringMatching(/provider-probe-.*-home,dst=\/opt\/ownbot\/provider-home/),
      ]));
      expect(probe?.join(" ")).not.toContain(`src=${installed.home},`);
    }
  } finally {
    vi.mocked(spawn).mockReset();
    vi.unstubAllGlobals();
  }
});

test.each([
  { provider: "cursor", entry: "cursor-agent", desktop: true, settleMs: undefined },
  { provider: "opencode", entry: "bin/opencode", desktop: false, settleMs: 3_200 },
  { provider: "mistral", entry: "vibe-acp", desktop: true, settleMs: 600 },
] as const)("$provider model discovery uses a scoped account computer and cleans it up", async ({ provider, entry, desktop, settleMs }) => {
  const release = inspectProviderRelease(provider)!;
  const catalog = { models: [{ id: "one", name: "One", efforts: ["medium"] }] };
  const exec = vi.fn(async () => ({
    start: async () => Readable.from([JSON.stringify(catalog)]),
    inspect: async () => ({ ExitCode: 0 }),
  }));
  const docker = { getContainer: vi.fn(() => ({ exec })) } as unknown as Docker;
  const computers = {
    ensure: vi.fn<ComputerService["ensure"]>(async () => ({
      providerRef: "account-computer", generation: 1, endpoint: { host: "172.20.0.2", port: 4100 },
      token: "a".repeat(64), specHash: "b".repeat(64), fresh: true,
    })),
    stop: vi.fn<ComputerService["stop"]>(async () => {}),
    list: async () => [],
    listTeams: async () => [],
  };
  const storage = createDockerProviderStorage({
    deployment: "test", image: "computer", proxyImage: "proxy", egressDns: [], masterKey: "master", limits: DEFAULT_LIMITS,
  }, {} as DockerEngine, computers, docker);
  expect(await storage.models(release)).toEqual(catalog);
  const [botId, scope, boot] = computers.ensure.mock.calls[0]!;
  expect(scope).toMatchObject({ profile: "agent", agentProvider: provider, egress: { revision: 1, hosts: release.hosts } });
  expect(boot?.desktop ?? true).toBe(desktop);
  expect(exec).toHaveBeenCalledWith(expect.objectContaining({
    Cmd: ["/usr/bin/timeout", "--kill-after=2s", "60s", "/usr/local/bin/node", "--disable-warning=ExperimentalWarning", "/opt/ownbot/apps/agent-computer/src/list-models.ts",
      "acp", `/opt/ownbot/provider-runtime/${entry}`, ...release.catalog.args],
    WorkingDir: "/opt/ownbot", AttachStdin: false, AttachStderr: false,
    ...(settleMs === undefined ? {} : { Env: expect.arrayContaining([`OWNBOT_MODEL_CATALOG_SETTLE_MS=${settleMs}`]) }),
  }));
  exec.mockRejectedValueOnce(new Error("private diagnostic"));
  await expect(storage.models(release)).rejects.toMatchObject({ code: "failed", message: "failed" });
  expect(computers.ensure.mock.calls[1]?.[0]).toBe(botId);
  expect(computers.stop.mock.calls).toEqual(Array.from({ length: 4 }, () => [botId, { ownerKey: scope.ownerKey, generation: 1, fence: 1 }]));
});

test("an update probes with the release mounts on fresh volumes and rejects unsafe CLI config", async () => {
  const config = { deployment: "test", image: "computer", proxyImage: "proxy", egressDns: [], masterKey: "master", limits: DEFAULT_LIMITS };
  const pin = inspectProviderRelease("opencode")!;
  const sha512 = createHash("sha512").update("fixture").digest("hex");
  const release = { ...pin, version: "999.0.0", artifacts: {
    x64: { url: pin.artifacts.x64.url, sha512 }, arm64: { url: pin.artifacts.arm64.url, sha512 },
  } };
  const remove = vi.fn(async (_name: string) => {});
  const engine = {
    inspectVolume: async () => null, createVolume: async () => {}, removeVolume: remove, verifyReadOnlyVolumes: async () => {},
  } as unknown as DockerEngine;
  const volumes = new Map<string, { labels: Record<string, string> }>();
  engine.createVolume = async (name, labels) => { volumes.set(name, { labels }); };
  engine.inspectVolume = async (name) => volumes.get(name) ?? null;
  const stage = vi.fn();
  const args: string[][] = [];
  vi.stubGlobal("fetch", vi.fn(async () => new Response("fixture")));
  vi.mocked(spawn).mockImplementation((_command, argv) => {
    const command = argv as string[];
    args.push(command);
    const child = new EventEmitter() as ReturnType<typeof spawn>;
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough() });
    queueMicrotask(() => {
      child.stdout!.emit("data", Buffer.from(command.includes('exec "$1" --version') ? "999.0.0" : '{"permissions":[],"mcpServers":[]}'));
      child.emit("close", 0);
    });
    return child;
  });
  try {
    const storage = createDockerProviderStorage(config, engine, {} as ComputerService, {} as Docker);
    await expect(storage.install(release, stage, true)).rejects.toMatchObject({ code: "failed" });
    expect(stage.mock.lastCall).toEqual(["isolation"]);
    const probe = args.at(-1)!;
    expect(probe).toContain("--network=none");
    expect(probe).toEqual(expect.arrayContaining([
      expect.stringMatching(/provider-probe-.*-home,dst=\/opt\/ownbot\/provider-home/),
      expect.stringContaining("dst=/opt/ownbot/opencode-config,readonly"),
    ]));
    expect(probe.join(" ")).not.toContain(providerVolumeNames(config.deployment, pin).home);
    expect(remove).toHaveBeenCalledTimes(3);
  } finally {
    vi.mocked(spawn).mockReset();
    vi.unstubAllGlobals();
  }
});

test("the provider account computer passes the supervisor's skill check for every skills mode", async () => {
  const config = { deployment: "test", image: "computer", proxyImage: "proxy", egressDns: [], masterKey: "master", limits: DEFAULT_LIMITS };
  for (const id of ["claude", "codex", "cursor"]) {
    const release = inspectProviderRelease(id)!;
    const computers = {
      ensure: vi.fn<ComputerService["ensure"]>(async () => ({
        providerRef: "account-computer", generation: 1, endpoint: { host: "172.20.0.2", port: 4100 },
        token: "a".repeat(64), specHash: "b".repeat(64), fresh: true,
      })),
      stop: vi.fn<ComputerService["stop"]>(async () => {}),
      list: async () => [],
      listTeams: async () => [],
    };
    const exec = vi.fn(async () => ({
      start: async () => Readable.from([JSON.stringify({ models: [{ id: "one", name: "One", efforts: [] }] })]),
      inspect: async () => ({ ExitCode: 0 }),
    }));
    const docker = { getContainer: vi.fn(() => ({ exec })) } as unknown as Docker;
    await createDockerProviderStorage(config, {} as DockerEngine, computers, docker).models(release);
    const [botId, request] = computers.ensure.mock.calls[0]!;
    expect(() => planSkillMounts(config, request.ownerKey, botId, request.agentProvider, request.skills), id).not.toThrow();
  }
});

const python3 = spawnSync("python3", ["--version"]).status === 0;

test.each(["x64", "arm64"] as const)("Hermes downloads its interpreter and wheels for the supervisor architecture (%s)", async (arch) => {
  const config = { deployment: "test", image: "computer", proxyImage: "proxy", egressDns: [], masterKey: "master", limits: DEFAULT_LIMITS };
  const pin = inspectProviderRelease("hermes")!;
  const python = pin.python!;
  const content = "fake Hermes download";
  const sha256 = createHash("sha256").update(content).digest("hex");
  const fixture = ({ url }: { url: string }) => ({ url, sha256 });
  const x64Wheel = python.wheels.x64.find(({ url }) => url.includes("x86_64.whl"))!;
  const arm64Wheel = python.wheels.arm64.find(({ url }) => url.includes("aarch64.whl"))!;
  const release = {
    ...pin,
    artifacts: { x64: fixture(pin.artifacts.x64), arm64: fixture(pin.artifacts.arm64) },
    python: { ...python, source: fixture(python.source), wheels: { x64: [fixture(x64Wheel)], arm64: [fixture(arm64Wheel)] } },
  };
  const volumes = new Map<string, Record<string, string>>();
  const engine = {
    inspectVolume: async (name: string) => volumes.has(name) ? { labels: volumes.get(name) } : null,
    createVolume: async (name: string, labels: Record<string, string>) => { volumes.set(name, labels); },
  } as unknown as DockerEngine;
  const originalArch = Object.getOwnPropertyDescriptor(process, "arch")!;
  Object.defineProperty(process, "arch", { value: arch });
  const storage = (() => {
    try {
      return createDockerProviderStorage(config, engine, {} as ComputerService, {} as Docker);
    } finally {
      Object.defineProperty(process, "arch", originalArch);
    }
  })();
  const fetchFixture = vi.fn<typeof fetch>(async () => new Response(content));
  vi.stubGlobal("fetch", fetchFixture);
  vi.mocked(spawn).mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough() });
    child.stdin.resume();
    child.stdin.on("finish", () => child.emit("close", 0));
    return child as unknown as ReturnType<typeof spawn>;
  });
  try {
    await storage.install(release);
    expect(fetchFixture.mock.calls.map(([url]) => String(url))).toEqual([
      pin.artifacts[arch].url, python.source.url, (arch === "x64" ? x64Wheel : arm64Wheel).url,
    ]);
  } finally {
    vi.mocked(spawn).mockReset();
    vi.unstubAllGlobals();
  }
});

test.skipIf(!python3)("a Python application is installed from its interpreter, source and wheels, and self-tested offline", () => {
  const work = mkdtempSync(join(tmpdir(), "ownbot-python-"));
  const runtime = join(work, "runtime");
  mkdirSync(runtime);
  // A stand-in interpreter (python/bin/python3 running the local python3), the source and one wheel.
  const interpreter = join(work, "py", "python", "bin");
  mkdirSync(interpreter, { recursive: true });
  writeFileSync(join(interpreter, "python3"), "#!/bin/sh\nexec python3 \"$@\"\n");
  chmodSync(join(interpreter, "python3"), 0o755);
  const source = join(work, "src", "app-1.0", "demo_cli");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "__init__.py"), "");
  writeFileSync(join(source, "main.py"), "import sys, demo_dep\ndef main():\n    print(demo_dep.VALUE, *sys.argv)\n    return 0 if sys.argv[1:] != ['fail'] else 3\n");
  const wheel = spawnSync("python3", ["-I", "-c", "import io, sys, zipfile; b = io.BytesIO(); z = zipfile.ZipFile(b, 'w'); z.writestr('demo_dep/__init__.py', 'VALUE = 42'); z.writestr('../escape.txt', 'no'); z.close(); sys.stdout.buffer.write(b.getvalue())"]).stdout;

  expect(sh(PYTHON_BEGIN, [runtime], spawnSync("tar", ["-czf", "-", "-C", join(work, "py"), "python"]).stdout)).toBe(0);
  expect(sh(PYTHON_SOURCE, [runtime], spawnSync("tar", ["-czf", "-", "-C", join(work, "src"), "app-1.0"]).stdout)).toBe(0);
  expect(sh(PYTHON_WHEEL, [runtime], wheel)).toBe(0);
  expect(existsSync(join(runtime, "site-packages", "demo_dep", "__init__.py"))).toBe(true);
  expect(existsSync(join(runtime, "escape.txt"))).toBe(false);

  const cli = join(runtime, "bin", "demo");
  const launcher = pythonLauncher(runtime, "demo_cli.main", "demo");
  expect(sh(PYTHON_FINISH, [runtime, cli, launcher])).toBe(0);
  expect(spawnSync(cli, ["fail"]).status).not.toBe(0);
  expect(spawnSync(cli, ["check"]).status).toBe(0);
  expect(existsSync(join(runtime, ".ownbot-verified"))).toBe(false);
  expect(readFileSync(join(runtime, "app", ".install_method"), "utf8")).toBe("docker");
  // The launcher ignores PYTHONPATH (isolated mode) and runs main() with the CLI's own argv.
  const run = spawnSync(cli, ["acp"], { env: { PATH: process.env.PATH ?? "", PYTHONPATH: "/nonexistent" } });
  expect(run.stdout.toString()).toBe("42 demo acp\n");
});
