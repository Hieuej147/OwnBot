import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, setLogger } from "../../../packages/contracts/src/logging/logger.ts";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { COMPUTER_SESSIONS_HEADER, ComputerHealthSchema, EnsureResponseSchema, SANDBOX_EGRESS_PROXY_HOST, type ComputerHealth, type EnsureRequest } from "../../../packages/contracts/src/sandbox.ts";
import { OwnerGatewayProviderSchema } from "../../../packages/contracts/src/providers.ts";
import { skillContentDigest, skillsDigest } from "../../../packages/contracts/src/skills.node.ts";
import { emptySkillSnapshot, planSkillMounts } from "./skills.ts";
import { desktopKey, openTeachInput, sealTeachInput, signDesktopOperation } from "../../../packages/contracts/src/sandbox-desktop.node.ts";
import { createComputerService } from "./computers.ts";
import { createWorkspaceBackups } from "./workspace-backups.ts";
import { signSupervisorRequest } from "../../../packages/contracts/src/sandbox-supervisor.node.ts";
import { inspectProviderRelease, PROVIDER_HOME, PROVIDER_RELEASES, PROVIDER_RUNTIME, TEAM_LOGIN_SUBPATH, providerVolumeLabels, providerVolumeNames, type ProviderRelease } from "./provider-lock.ts";
import { createProviderRuntimeCatalog } from "./provider-runtime-catalog.ts";
import { createProviderService } from "./providers.ts";
import { readSupervisorSettings } from "./config.ts";
import { type DockerEngine, EngineUnavailableError } from "./engine.ts";
import { createSupervisorApp } from "./server.ts";
import { createSupervisorScreens } from "./screens.ts";
import { ownerFilePathHash, signScreenToken, type ScreenClaims } from "../../../packages/contracts/src/screen-token.node.ts";
import { TEACH_DURATION_MS } from "../../../packages/contracts/src/teach-task.ts";
import { type ComputerSpec, type ContainerSpec, DEFAULT_LIMITS, LABEL, PROXY_UID, type SupervisorConfig, computerSpec, computerToken, egressPolicyHash, proxySpec, resourceNames } from "./spec.ts";

const BOT = "11111111-1111-4111-8111-111111111111";
const OTHER_BOT = "22222222-2222-4222-8222-222222222222";
const OWNER = createHash("sha256").update(`ownbot.owner.v1|test|${OTHER_BOT}|${BOT}`).digest("hex");
const specTarget = { ownerKey: OWNER, botId: BOT, generation: 1 };
const STRANGER = "b".repeat(64);
const TOKEN = "t".repeat(40);
const config: SupervisorConfig = { deployment: "test", image: `sha256:${"c".repeat(64)}`, proxyImage: `sha256:${"f".repeat(64)}`, egressDns: ["192.0.2.53"], masterKey: "m".repeat(40), limits: DEFAULT_LIMITS };
const EGRESS = { revision: 2, hosts: ["api.example.com"] };
/** An ensure envelope of `generation` with the bot's policy. */
const ensureOf = (generation: number, fence: number, ownerKey = OWNER, egress = EGRESS) => ({ ownerKey, generation, fence, egress });

function pinnedSnapshot(revisionId = BOT) {
  const content = "---\nname: release-notes\ndescription: Draft release notes.\n---\nUse short bullets.";
  const skills = [{ slug: "release-notes", revisionId, content, contentDigest: skillContentDigest(content) }];
  return { digest: skillsDigest(skills), skills };
}

/** An in-memory Docker engine: resources by name, with labels; records every call. */
function memoryEngine(options: { images?: string[]; down?: boolean; proxyStarts?: boolean; desktopStarts?: boolean; firewall?: boolean } = {}) {
  const volumes = new Map<string, Record<string, string>>();
  const networks = new Map<string, { labels: Record<string, string>; internal: boolean; bridgeName: string | null }>();
  const containers = new Map<string, { instance: string; spec: ContainerSpec; running: boolean; stdin?: string; desktopStdin?: string; networks: string[] }>();
  const calls: string[] = [];
  const up = () => {
    if (options.down) throw new EngineUnavailableError();
  };
  const engine: DockerEngine = {
    async ping() { up(); },
    async imageExists(reference) { return (options.images ?? [config.image, config.proxyImage]).includes(reference); },
    async inspectVolume(name) { const labels = volumes.get(name); return labels ? { labels } : null; },
    async createVolume(name, labels) { calls.push(`createVolume ${name}`); volumes.set(name, labels); },
    async listVolumes(labels) { return [...volumes].filter(([, found]) => Object.entries(labels).every(([key, value]) => found[key] === value)).map(([name]) => name); },
    async removeVolume(name) { volumes.delete(name); },
    async verifyReadOnlyVolumes() {},
    async verifyReadOnlyMounts() {},
    async inspectNetwork(name) { return networks.get(name) ?? null; },
    async createNetwork(name, labels, network) { calls.push(`createNetwork ${name}`); networks.set(name, { labels, internal: network.internal, bridgeName: network.bridgeName }); },
    async verifyWebAccessFirewall(network, bridge) {
      calls.push(`verifyWebAccessFirewall ${network} ${bridge}`);
      return options.firewall === true;
    },
    async removeNetwork(name) { calls.push(`removeNetwork ${name}`); networks.delete(name); },
    async connectNetwork(network, container) { calls.push(`connectNetwork ${network} ${container}`); containers.get(container)!.networks.push(network); },
    async inspectContainer(name) {
      const found = containers.get(name);
      if (!found) return null;
      const addresses = Object.fromEntries(found.running ? found.networks.map((network, index) => [network, `172.30.${index}.2`]) : []);
      return { instance: found.instance, labels: found.spec.body.Labels, running: found.running, ip: Object.values(addresses)[0] ?? null, networks: addresses };
    },
    async createContainer(spec) {
      calls.push(`createContainer ${spec.name}`);
      const host = spec.body.HostConfig as { NetworkMode: string };
      containers.set(spec.name, { instance: randomBytes(32).toString("hex"), spec, running: false, networks: [host.NetworkMode] });
    },
    async startContainer(name, stdin) {
      calls.push(`startContainer ${name}`);
      const entry = containers.get(name)!;
      // A proxy image that exits at once (bad policy, broken image): never running.
      entry.running = !(options.proxyStarts === false && name === resourceNames(config, BOT).proxy);
      if (stdin !== undefined) entry.stdin = stdin;
    },
    async startDesktop(name, key) {
      calls.push(`startDesktop ${name}`);
      if (options.desktopStarts === false) throw new EngineUnavailableError();
      const entry = containers.get(name)!;
      expect(entry.running).toBe(true);
      entry.desktopStdin = key;
    },
    async closeBrowser() { return true; },
    async removeContainer(name) { calls.push(`removeContainer ${name}`); containers.delete(name); },
    async listContainers(labels) {
      return [...containers].filter(([, entry]) => Object.entries(labels).every(([key, value]) => entry.spec.body.Labels[key] === value))
        .map(([name, entry]) => ({ name, labels: entry.spec.body.Labels, state: entry.running ? "running" : "created" }));
    },
  };
  return { engine, volumes, networks, containers, calls };
}

/** A computer whose desktop attaches at once; tests of the lazy start replace these. */
const DESKTOP_UP = { attachDesktop: async () => true, desktopAttached: async () => true };
const DESKTOP_READY = { probe: async () => true };

function service(engine: DockerEngine, ready: () => Promise<boolean | ComputerHealth> = async () => true) {
  return createComputerService({ ...DESKTOP_UP, config, engine, ready, proxyReady: async () => true });
}

test("maintenance restores a chosen revision into a replacement runtime and keeps CLI login volumes separate", async () => {
  const root = await mkdtemp(join(tmpdir(), "ownbot-workspace-service-"));
  try {
    const { engine, containers, volumes } = memoryEngine();
    const backups = createWorkspaceBackups(root);
    const release = inspectProviderRelease("codex")!;
    const provider = providerVolumeNames(config.deployment, release);
    volumes.set(provider.runtime, providerVolumeLabels(config.deployment, release.id, "runtime"));
    volumes.set(provider.home, providerVolumeLabels(config.deployment, release.id, "home"));
    const archive = (data: string) => Buffer.from(`${JSON.stringify({ path: "notes.txt", type: "file", mode: 420, size: data.length })}\n${JSON.stringify({ data: Buffer.from(data).toString("base64") })}\n{"end":true}\n`);
    const base = resourceNames(config, BOT).volume;
    const contents = new Map<string, Buffer>([[base, archive("first")], [provider.home, Buffer.from("fake CLI credentials")]]);
    let diskFull = false;
    engine.readWorkspace = async (_image, volume, operation) => {
      if (operation.action === "list") return { entries: [], truncated: false };
      const record = JSON.parse(contents.get(volume)!.toString().split("\n")[1]!) as { data: string };
      return Buffer.from(record.data, "base64");
    };
    engine.workspaceArchive = vi.fn(async (_image, volume, _signal, transfer) => {
      expect(volume).not.toBe(provider.home);
      expect(volume).not.toBe(provider.runtime);
      expect(volume.startsWith(base)).toBe(true);
      if ("export" in transfer) {
        if (diskFull) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        const bytes = contents.get(volume)!;
        await transfer.export((async function* () { yield bytes; })());
      } else {
        const records = [];
        for await (const bytes of transfer.restore) records.push(bytes);
        contents.set(volume, Buffer.concat(records));
      }
    });
    const create = () => createComputerService({ ...DESKTOP_UP, config, engine, backups, ready: async () => true, proxyReady: async () => true });
    const computers = create();
    const ensure = (generation: number, fence: number) => ({ ...ensureOf(generation, fence), profile: "agent" as const, agentProvider: "codex", skills: { digest: skillsDigest([]), skills: [] } });
    const first = await computers.ensure(BOT, ensure(1, 1));
    const instance = containers.get(first.providerRef)?.instance;
    await computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 2, graceful: true, activity: "idle" });
    const scope = { ownerKey: OWNER, botId: BOT };
    const revisions = await backups.revisions(scope);
    expect(revisions).toHaveLength(1);
    const { id } = revisions[0]!;
    const second = await computers.ensure(BOT, ensure(2, 3));
    expect(containers.get(second.providerRef)?.instance).not.toBe(instance);
    contents.set(base, archive("second"));
    diskFull = true;
    const failedUpdate = { ownerKey: OWNER, generation: 2, fence: 4, operation: { action: "update" as const } };
    await expect(computers.workspace!(BOT, failedUpdate, new AbortController().signal)).rejects.toMatchObject({ code: "backup_failed" });
    expect(containers.has(second.providerRef)).toBe(true);
    await computers.stop(BOT, { ownerKey: OWNER, generation: 2, fence: 5, graceful: true, activity: "idle" });
    await expect(computers.workspace!(BOT, { ...failedUpdate, fence: 5, operation: { action: "preview", path: "notes.txt" } }, new AbortController().signal)).resolves.toEqual(Buffer.from("second"));
    expect(await backups.revisions(scope)).toEqual(revisions);
    diskFull = false;
    const recover = { ownerKey: OWNER, generation: 2, fence: 6, operation: { action: "recover" as const, revision: id } };
    await expect(computers.workspace!(BOT, recover, new AbortController().signal)).resolves.toEqual({ ok: true });
    const restarted = create();
    await expect(restarted.workspace!(BOT, recover, new AbortController().signal)).rejects.toMatchObject({ code: "conflict" });
    await expect(restarted.ensure(BOT, ensure(2, 6))).rejects.toMatchObject({ code: "conflict" });
    await expect(restarted.stop(BOT, { ownerKey: OWNER, generation: 2, fence: 6, graceful: true })).rejects.toMatchObject({ code: "conflict" });
    await expect(restarted.workspace!(BOT, { ...recover, operation: { action: "preview", path: "notes.txt" } }, new AbortController().signal)).resolves.toEqual(Buffer.from("first"));
    const replacement = await restarted.ensure(BOT, ensure(3, 6));
    const mounts = (containers.get(replacement.providerRef)!.spec.body.HostConfig as ComputerSpec["body"]["HostConfig"]).Mounts;
    const activeVolume = mounts.find(({ Target }) => Target === "/workspace")!.Source;
    expect(activeVolume).not.toBe(base);
    expect(contents.get(activeVolume)).toEqual(archive("first"));
    expect(mounts).toContainEqual(expect.objectContaining({ Source: provider.home, Target: PROVIDER_HOME }));
    expect(contents.get(provider.home)).toEqual(Buffer.from("fake CLI credentials"));
    expect(volumes.has(base)).toBe(false);

    const update = { ownerKey: OWNER, generation: 3, fence: 7, operation: { action: "update" as const } };
    await expect(restarted.workspace!(BOT, update, new AbortController().signal)).resolves.toEqual({ ok: true });
    const updated = await restarted.ensure(BOT, ensure(4, 7));
    const updatedMounts = (containers.get(updated.providerRef)!.spec.body.HostConfig as ComputerSpec["body"]["HostConfig"]).Mounts;
    expect(updatedMounts).toContainEqual(expect.objectContaining({ Source: activeVolume, Target: "/workspace" }));
    const reset = { ownerKey: OWNER, generation: 4, fence: 8, operation: { action: "reset" as const } };
    await expect(restarted.workspace!(BOT, reset, new AbortController().signal)).resolves.toEqual({ ok: true });
    await expect(restarted.workspace!(BOT, { ...reset, operation: { action: "list", path: "." } }, new AbortController().signal)).resolves.toEqual({ entries: [], truncated: false });
    expect(contents.get(provider.home)).toEqual(Buffer.from("fake CLI credentials"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("idle removal waits for a managed job, then removes the runtime and hides the old job generation", async () => {
  const { engine, containers } = memoryEngine();
  let active = true;
  const jobId = `1.${OTHER_BOT}`;
  const jobs = vi.fn<typeof fetch>(async (input) => String(input).endsWith("/jobs/activity")
    ? Response.json({ active })
    : Response.json({ jobId, status: "completed", exitCode: 0, stdout: "done", stderr: "", truncated: false }));
  const computers = createComputerService({ ...DESKTOP_UP, config, engine, fetch: jobs, ready: async () => true, proxyReady: async () => true });
  const app = createSupervisorApp({ token: TOKEN, computers, healthy: async () => true });
  const current = await computers.ensure(BOT, ensureOf(1, 1));
  const stop = { ownerKey: OWNER, generation: 1, fence: 2, graceful: true as const, activity: "idle" as const };
  await expect(computers.stop(BOT, stop)).rejects.toMatchObject({ code: "busy" });
  expect(containers.has(current.providerRef)).toBe(true);
  active = false;
  const path = `/computers/${BOT}/job`;
  const status = (fence: number, signed = true, userId = OTHER_BOT) => {
    const issuedAt = Date.now();
    const body = JSON.stringify({ ownerKey: OWNER, generation: 1, fence, action: "status", jobId, authority: {
      userId, botId: BOT, generation: 1, fence, runId: OTHER_BOT, operationId: BOT, issuedAt, expiresAt: issuedAt + 30_000,
    } });
    return app.request(path, { method: "POST", body, headers: {
      authorization: `Bearer ${TOKEN}`, "x-ownbot-signature": signSupervisorRequest(TOKEN, signed ? path : `${path}/other`, body),
    } });
  };
  expect((await status(3, false)).status).toBe(401);
  expect((await status(3, true, BOT)).status).toBe(404);
  expect(await (await status(3)).json()).toMatchObject({ jobId, status: "completed" });
  await computers.stop(BOT, { ...stop, fence: 4 });
  expect(containers.has(current.providerRef)).toBe(false);
  await computers.ensure(BOT, ensureOf(2, 5));
  expect((await status(6)).status).toBe(404);
});

test("a retiring runtime drains live work without admitting joins and can stop with a screen attached", async () => {
  const { engine, containers } = memoryEngine();
  let removing!: () => void;
  const removingComputer = new Promise<void>((resolve) => { removing = resolve; });
  let finishRemoval!: () => void;
  const blockedRemoval = new Promise<void>((resolve) => { finishRemoval = resolve; });
  onTestFinished(finishRemoval);
  const removeContainer = engine.removeContainer;
  const name = resourceNames(config, BOT).container;
  engine.removeContainer = async (container) => {
    if (container === name) {
      removing();
      await blockedRemoval;
    }
    await removeContainer(container);
  };
  let retiring = false;
  let active = false;
  const revokeScreen = vi.fn();
  const computers = createComputerService({
    ...DESKTOP_UP, config, engine, ready: async () => true, proxyReady: async () => true,
    fetch: async () => Response.json({ active, retiring }),
    screenInUse: () => true, revokeScreen,
  });
  const first = await computers.ensure(BOT, ensureOf(1, 1));
  const instance = containers.get(first.providerRef)?.instance;
  const stop = { ownerKey: OWNER, generation: 1, fence: 1, activity: "idle" as const };
  active = retiring = true;
  await expect(computers.ensure(BOT, { ...ensureOf(1, 1), join: true })).rejects.toMatchObject({ code: "busy" });
  await expect(computers.stop(BOT, stop)).rejects.toMatchObject({ code: "busy" });
  expect(containers.get(first.providerRef)?.instance).toBe(instance);
  expect(revokeScreen).not.toHaveBeenCalled();
  active = false;
  const stopping = computers.stop(BOT, stop);
  await Promise.race([removingComputer, stopping]);
  expect(containers.get(first.providerRef)?.instance).toBe(instance);
  expect(revokeScreen).toHaveBeenCalledWith(BOT, OWNER);
  const ensuring = computers.ensure(BOT, ensureOf(2, 2));
  retiring = false;
  finishRemoval();
  await stopping;
  await expect(ensuring).resolves.toMatchObject({ fresh: true, generation: 2 });
  expect(containers.get(first.providerRef)?.instance).not.toBe(instance);
});

test("a new generation replaces a runtime that no longer answers, and a join reports it unavailable", async () => {
  const { engine, containers } = memoryEngine();
  let wedged: unknown;
  const computers = createComputerService({ ...DESKTOP_UP, config, engine, ready: async () => true, proxyReady: async () => true,
    fetch: async () => {
      if (wedged !== undefined && containers.get(resourceNames(config, BOT).container)?.instance === wedged) throw new Error("no answer");
      return Response.json({ active: false });
    },
  });
  const first = await computers.ensure(BOT, ensureOf(1, 1));
  wedged = containers.get(first.providerRef)!.instance;
  await expect(computers.ensure(BOT, { ...ensureOf(1, 1), join: true })).rejects.toMatchObject({ code: "unavailable" });
  expect(containers.get(first.providerRef)?.instance).toBe(wedged);
  expect(await computers.ensure(BOT, ensureOf(2, 2))).toMatchObject({ fresh: true, generation: 2 });
  expect(containers.get(first.providerRef)?.instance).not.toBe(wedged);
});

test("ensure joins unchanged security settings while sessions are live and replaces an idle runtime", async () => {
  const { engine, containers, volumes } = memoryEngine();
  for (const id of ["codex", "pi"] as const) {
    const release = inspectProviderRelease(id)!;
    const names = providerVolumeNames(config.deployment, release);
    volumes.set(names.runtime, providerVolumeLabels(config.deployment, id, "runtime"));
    volumes.set(names.home, providerVolumeLabels(config.deployment, id, "home"));
  }
  let active = false;
  const computers = createComputerService({ ...DESKTOP_UP, config, engine, ready: async () => true, proxyReady: async () => true,
    fetch: async () => Response.json({ active }, { headers: { [COMPUTER_SESSIONS_HEADER]: "3" } }),
  });
  const request = { ...ensureOf(1, 1), profile: "agent" as const, agentProvider: "codex", skills: pinnedSnapshot() };
  const first = await computers.ensure(BOT, request);
  const instance = containers.get(first.providerRef)?.instance;
  expect(first.sessionCapacity).toBe(3);
  active = true;
  const edited = { ...request, skills: pinnedSnapshot(OTHER_BOT) };
  expect(await computers.ensure(BOT, edited)).toMatchObject({ fresh: false, specHash: first.specHash });
  expect(containers.get(first.providerRef)?.instance).toBe(instance);
  const proxyName = resourceNames(config, BOT).proxy;
  const proxyInstance = containers.get(proxyName)?.instance;
  expect(await computers.ensure(BOT, { ...ensureOf(1, 1), join: true })).toMatchObject({ fresh: false, specHash: first.specHash });
  expect(containers.get(proxyName)?.instance).toBe(proxyInstance);
  const restricted = { ...edited, egress: { revision: 3, hosts: [] } };
  await computers.ensure(BOT, restricted);
  await computers.ensure(BOT, edited);
  const proxy = containers.get(resourceNames(config, BOT).proxy);
  expect(proxy?.spec.body.Labels[LABEL.egressRevision]).toBe("3");
  await expect(computers.ensure(BOT, { ...request, agentProvider: "pi" })).rejects.toMatchObject({ code: "busy" });
  await expect(computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 1 })).rejects.toMatchObject({ code: "busy" });
  active = false;
  expect(await computers.ensure(BOT, { ...restricted, fence: 2 })).toMatchObject({ fresh: true });
  expect(containers.get(first.providerRef)?.instance).not.toBe(instance);
  active = true;
  await computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 3, revoke: true });
  expect(containers.has(first.providerRef)).toBe(false);
});

test("a provider update preserves a running computer and switches the next claim to the verified runtime", async () => {
  const { engine, volumes, containers, calls } = memoryEngine();
  const previous = inspectProviderRelease("codex")!;
  const next = { ...previous, version: "999.0.0" };
  const priorVolumes = providerVolumeNames(config.deployment, previous);
  const newVolumes = providerVolumeNames(config.deployment, next);
  volumes.set(priorVolumes.home, providerVolumeLabels(config.deployment, previous.id, "home"));
  volumes.set(priorVolumes.runtime, providerVolumeLabels(config.deployment, previous.id, "runtime"));
  const verified = new Set([previous.version]);
  const installed = async (release: ProviderRelease) => verified.has(release.version);
  let staged!: () => void;
  let verify!: () => void;
  const staging = new Promise<void>((resolve) => { staged = resolve; });
  const verification = new Promise<void>((resolve) => { verify = resolve; });
  const runtime = createProviderRuntimeCatalog(installed, [previous, next]);
  const computers = createComputerService({ ...DESKTOP_UP,
    config, engine, ready: async () => true, proxyReady: async () => true, resolveProviderRuntime: runtime.resolveInstalled,
  });
  const providers = createProviderService({
    installed, ready: async () => true,
    install: async (release) => {
      await engine.createVolume(providerVolumeNames(config.deployment, release).runtime, providerVolumeLabels(config.deployment, release.id, "runtime"));
      staged();
      await verification;
      verified.add(release.version);
    },
    connect: async () => { throw new Error("Unexpected connect"); },
    models: async () => ({ models: [] }),
    disconnect: async () => {},
    setKey: async () => {},
  }, runtime);
  const request = { ...ensureOf(1, 1), profile: "agent" as const, agentProvider: "codex", skills: { digest: skillsDigest([]), skills: [] } };
  const running = await computers.ensure(BOT, request);
  const runningContainer = containers.get(running.providerRef);
  const mounts = (ref: string) =>
    (containers.get(ref)?.spec.body.HostConfig as { Mounts: unknown[] }).Mounts;
  expect(running.agentVersion).toBe(previous.version);
  expect(await providers.status("codex")).toMatchObject({ version: previous.version, updateVersion: next.version, status: "ready" });

  const startUpdate = () => providers.command("codex", { action: "update", version: next.version });
  const first = startUpdate();
  await staging;
  try {
    await expect(startUpdate()).rejects.toMatchObject({ code: "conflict" });
    expect(await providers.status("codex")).toMatchObject({ version: previous.version, updateVersion: next.version });
    expect((await computers.ensure(OTHER_BOT, request)).agentVersion).toBe(previous.version);
  } finally {
    verify();
  }
  expect(await first).toMatchObject({ version: next.version, status: "ready" });
  expect((await providers.status("codex")).updateVersion).toBeUndefined();
  expect(containers.get(running.providerRef)).toBe(runningContainer);
  expect(calls).not.toContain(`removeContainer ${running.providerRef}`);
  expect(volumes.has(priorVolumes.runtime)).toBe(true);
  expect(mounts(running.providerRef)).toContainEqual({ Source: priorVolumes.runtime, Target: PROVIDER_RUNTIME, Type: "volume", ReadOnly: true });

  const retry = await computers.ensure(BOT, { ...request, fence: 2, agentVersion: running.agentVersion });
  expect(retry).toMatchObject({ fresh: false, agentVersion: previous.version });
  const newRun = await computers.ensure(BOT, { ...request, fence: 3 });
  expect(newRun).toMatchObject({ fresh: true, agentVersion: next.version });
  expect(mounts(newRun.providerRef)).toContainEqual({ Source: newVolumes.runtime, Target: PROVIDER_RUNTIME, Type: "volume", ReadOnly: true });
  expect(newVolumes.home).toBe(priorVolumes.home);
});

test("graceful stop refuses control and a same-generation egress revoke interrupts browser close", async () => {
  const { engine, calls } = memoryEngine();
  let entered!: (signal: AbortSignal) => void;
  const closing = new Promise<AbortSignal>((resolve) => { entered = resolve; });
  const never = new Promise<boolean>(() => {});
  engine.closeBrowser = vi.fn((_name, _generation, _key, signal) => {
    entered(signal);
    return never;
  });
  const key = "screen-key".repeat(5);
  const computers = createComputerService({ ...DESKTOP_UP,
    config, engine, ready: async () => true, proxyReady: async () => true,
    revokeScreen: (_botId, ownerKey) => screens.revokeControl(ownerKey),
  });
  const screens = createSupervisorScreens(config, engine, key, Date.now, computers.isClosing, DESKTOP_READY);
  await computers.ensure(BOT, ensureOf(1, 1));
  const instance = (await engine.inspectContainer(resourceNames(config, BOT).container))!.instance;
  const control = () => screens.mode(BOT, `Bearer ${signScreenToken(key, {
    userId: OTHER_BOT, botId: BOT, ownerKey: OWNER, generation: 1, instance, sessionId: crypto.randomUUID(),
    expiresAt: Date.now() + 30_000, purpose: "session", action: "control",
  })}`);
  expect(await control()).not.toBeNull();
  const stop = computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 2, graceful: true });
  const signal = await closing;
  expect(await control()).toBeNull();
  expect(calls.filter((call) => call.startsWith("removeContainer"))).toEqual([]);

  const revoke = computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 3, revoke: true });
  expect(signal.aborted).toBe(true);
  await stop;
  await expect(revoke).rejects.toMatchObject({ code: "not_found" });
  const names = resourceNames(config, BOT);
  expect(calls).toContain(`removeContainer ${names.proxy}`);
  expect(engine.closeBrowser).toHaveBeenCalledExactlyOnceWith(names.container, 1, expect.any(String), signal);
  await expect(computers.ensure(BOT, ensureOf(1, 4))).rejects.toMatchObject({ code: "conflict" });
});

test("owner stop releases screen control, while idle stop waits for control and its last activity", async () => {
  const { engine, containers } = memoryEngine();
  let now = 1_800_000_000_000;
  const key = "screen-key".repeat(5);
  const computers = createComputerService({ ...DESKTOP_UP,
    config, engine, ready: async () => true, proxyReady: async () => true,
    revokeScreen: (_botId, ownerKey) => screens.revokeControl(ownerKey),
    screenInUse: (_botId, generation, activity, ownerKey): boolean => screens.inUse(ownerKey, generation, activity),
  });
  const screens = createSupervisorScreens({ ...config, idleMs: 45 * 60_000 }, engine, key, () => now, computers.isClosing, DESKTOP_READY);
  await computers.ensure(BOT, ensureOf(1, 1));
  const instance = (await engine.inspectContainer(resourceNames(config, BOT).container))!.instance;
  const claims = { userId: OTHER_BOT, botId: BOT, ownerKey: OWNER, generation: 1, instance,
    sessionId: crypto.randomUUID(), expiresAt: now + 30_000, purpose: "session" } as const;
  const mode = (action: "control" | "release") =>
    screens.mode(BOT, `Bearer ${signScreenToken(key, { ...claims, action })}`);
  const stop = { ownerKey: OWNER, generation: 1, fence: 2, graceful: true } as const;
  expect(await mode("control")).toBeTruthy();
  await expect(computers.stop(BOT, { ...stop, activity: "idle" })).rejects.toMatchObject({ code: "busy" });
  expect(computers.isClosing(BOT, 1, OWNER)).toBe(false);
  expect(await mode("release")).toBeTruthy();
  expect(screens.inUse(OWNER, 1, "idle")).toBe(true);
  now += 45 * 60_000 - 1;
  expect(screens.inUse(OWNER, 1, "idle")).toBe(true);
  now += 1;
  expect(screens.inUse(OWNER, 1, "idle")).toBe(false);
  expect(await screens.mode(BOT, `Bearer ${signScreenToken(key, { ...claims, expiresAt: now + 30_000, action: "control" })}`)).toBeTruthy();
  await computers.stop(BOT, { ...stop, activity: "owner" });
  expect(containers.has(resourceNames(config, BOT).container)).toBe(false);
});

test("a failed close removes the runtime and proxy, and direct revocation bypasses close", async () => {
  const { engine } = memoryEngine();
  engine.closeBrowser = vi.fn().mockRejectedValue(new Error("Desktop unavailable"));
  const computers = service(engine);
  const names = resourceNames(config, BOT);
  await computers.ensure(BOT, ensureOf(1, 1));
  await computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 2, graceful: true });
  expect(await engine.inspectContainer(names.container)).toBeNull();
  expect(await engine.inspectContainer(names.proxy)).toBeNull();
  await computers.ensure(BOT, ensureOf(2, 3));
  await computers.stop(BOT, { ownerKey: OWNER, generation: 2, fence: 4, revoke: true });
  await computers.ensure(BOT, ensureOf(3, 5));
  const queued = computers.stop(BOT, { ownerKey: OWNER, generation: 3, fence: 6, graceful: true });
  const revoke = computers.stop(BOT, { ownerKey: OWNER, generation: 3, fence: 7, revoke: true });
  await queued;
  await expect(revoke).rejects.toMatchObject({ code: "not_found" });
  expect(engine.closeBrowser).toHaveBeenCalledTimes(1);
  expect(await engine.inspectContainer(names.proxy)).toBeNull();
});

test("an updated computer image replaces the managed container while retaining both persistent volumes", async () => {
  const updated = { ...config, image: `sha256:${"d".repeat(64)}` };
  const { engine, volumes, containers, calls } = memoryEngine({ images: [config.image, updated.image, config.proxyImage] });
  const names = resourceNames(config, BOT);
  const original = await service(engine).ensure(BOT, ensureOf(1, 1));
  const previous = containers.get(names.container)!;
  const workspace = volumes.get(names.volume);
  const desktop = volumes.get(names.browserProfile);
  const afterUpdate = createComputerService({ ...DESKTOP_UP, config: updated, engine, ready: async () => true, proxyReady: async () => true });
  const replacement = await afterUpdate.ensure(BOT, ensureOf(1, 2));
  expect(replacement).toMatchObject({ fresh: true, generation: original.generation });
  expect(replacement.specHash).not.toBe(original.specHash);
  expect(containers.get(names.container)?.instance).not.toBe(previous.instance);
  expect(containers.get(names.container)?.spec.body.Image).toBe(updated.image);
  expect(volumes.get(names.volume)).toBe(workspace);
  expect(volumes.get(names.browserProfile)).toBe(desktop);
  expect(calls.filter((call) => call === `createVolume ${names.volume}` || call === `createVolume ${names.browserProfile}`)).toHaveLength(2);
});

test("switching runtimes replaces the computer and retains its workspace", async () => {
  const { engine, volumes, containers } = memoryEngine();
  const names = resourceNames(config, BOT);
  const original = await service(engine).ensure(BOT, ensureOf(1, 1));
  const workspace = volumes.get(names.volume);
  const selected = { ...config, runtime: "runsc" } as const;
  const computers = createComputerService({ ...DESKTOP_UP, config: selected, engine, ready: async () => true, proxyReady: async () => true });
  const replacement = await computers.ensure(BOT, ensureOf(1, 2));
  expect(replacement).toMatchObject({ fresh: true, generation: original.generation });
  expect(replacement.specHash).not.toBe(original.specHash);
  expect(containers.get(names.container)?.spec.body.HostConfig).toHaveProperty("Runtime", "runsc");
  expect(volumes.get(names.volume)).toBe(workspace);
});

// gVisor's network stack cannot reach Docker's embedded DNS on a user-defined network.
test("a gVisor computer finds its proxy by address and follows a new proxy address", async () => {
  const { engine, containers } = memoryEngine();
  const names = resourceNames(config, BOT);
  let proxyAddress = "172.30.0.2";
  const inspect = engine.inspectContainer.bind(engine);
  engine.inspectContainer = async (name) => {
    const found = await inspect(name);
    return found && name === names.proxy ? { ...found, networks: { ...found.networks, [names.network]: proxyAddress } } : found;
  };
  const computers = createComputerService({ ...DESKTOP_UP, config: { ...config, runtime: "runsc" }, engine, ready: async () => true, proxyReady: async () => true });
  const hostConfig = () => containers.get(names.container)?.spec.body.HostConfig;

  const first = await computers.ensure(BOT, ensureOf(1, 1));
  expect(hostConfig()).toHaveProperty("ExtraHosts", [`${SANDBOX_EGRESS_PROXY_HOST}:172.30.0.2`]);
  expect(await computers.ensure(BOT, ensureOf(1, 1))).toMatchObject({ fresh: false, specHash: first.specHash });

  proxyAddress = "172.30.0.9";
  const moved = await computers.ensure(BOT, ensureOf(1, 1));
  expect(moved).toMatchObject({ fresh: true, generation: 1 });
  expect(moved.specHash).not.toBe(first.specHash);
  expect(hostConfig()).toHaveProperty("ExtraHosts", [`${SANDBOX_EGRESS_PROXY_HOST}:172.30.0.9`]);

  const runc = memoryEngine();
  await service(runc.engine).ensure(BOT, ensureOf(1, 1));
  expect(runc.containers.get(names.container)?.spec.body.HostConfig).not.toHaveProperty("ExtraHosts");
});

describe("computer isolation and resource settings", () => {
  test("masks the Codex config and saved rules while keeping its home writable", () => {
    const spec = computerSpec(config, { ...specTarget, profile: "agent", release: inspectProviderRelease("codex") });
    expect(spec.body.HostConfig.Mounts).toEqual(expect.arrayContaining([
      expect.objectContaining({ Target: "/opt/ownbot/provider-home", ReadOnly: false }),
      expect.objectContaining({ Target: "/opt/ownbot/provider-home/config.toml", ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: "config.toml" } }),
      expect.objectContaining({ Target: "/opt/ownbot/provider-home/rules", ReadOnly: true, VolumeOptions: { NoCopy: true } }),
      expect.objectContaining({ Target: "/workspace/.codex", ReadOnly: true, VolumeOptions: { NoCopy: true } }),
    ]));
  });

  test.each(PROVIDER_RELEASES)("plans the protected paths for $id", (release) => {
    const targets: Partial<Record<ProviderRelease["id"], string[]>> = {
      codex: [`${PROVIDER_HOME}/config.toml`, `${PROVIDER_HOME}/rules`, "/workspace/.codex"],
      opencode: ["/opt/ownbot/opencode-config", `${PROVIDER_HOME}/.agents`],
      antigravity: ["/workspace/.agents", "/workspace/.agent", "/workspace/_agents", "/workspace/_agent", "/workspace/.gemini"],
      cursor: ["/workspace/.cursor", "/workspace/.agents", `${PROVIDER_HOME}/.agents`],
    };
    const spec = computerSpec(config, { ...specTarget, profile: "agent", release });
    expect(spec.providerConfig?.mounts.map(({ Target }) => Target)).toEqual(targets[release.id] ?? []);
    for (const mount of spec.providerConfig?.mounts ?? []) {
      expect(mount).toMatchObject({ Type: "volume", ReadOnly: true, VolumeOptions: { NoCopy: true } });
      expect(spec.body.HostConfig.Mounts).toContainEqual(mount);
    }
  });

  test("changes the computer hash when protected contents or launch settings change", () => {
    const release = inspectProviderRelease("codex")!;
    const spec = computerSpec(config, { ...specTarget, profile: "agent", release });
    const mounts = release.isolation.mounts.map((entry) => entry.file
      ? { ...entry, file: { ...entry.file, content: `${entry.file.content}\n# Changed content` } } : entry);
    const updated = computerSpec(config, { ...specTarget, profile: "agent", release: { ...release, isolation: { ...release.isolation, mounts } } });
    expect(updated.specHash).not.toBe(spec.specHash);
    expect(updated.providerConfig?.mounts[0]?.Source).not.toBe(spec.providerConfig?.mounts[0]?.Source);
    expect(computerSpec(config, { ...specTarget, profile: "agent", release: { ...release, home: [] } }).specHash).not.toBe(spec.specHash);
  });

  test("an agent profile increases resources and keeps its own token and network", () => {
    const tool = computerSpec(config, specTarget);
    const agent = computerSpec(config, { ...specTarget, profile: "agent" });
    expect(agent.specHash).not.toBe(tool.specHash);
    expect(agent.body.HostConfig).toMatchObject({
      Memory: 2 * 1024 ** 3, MemorySwap: 2 * 1024 ** 3, NanoCpus: 2_000_000_000,
      NetworkMode: tool.body.HostConfig.NetworkMode,
      ReadonlyRootfs: true, CapDrop: ["ALL"],
    });
    expect(agent.body.Env).toEqual([...tool.body.Env, "OWNBOT_SANDBOX_PROFILE=agent"]);
    expect(JSON.stringify(agent)).not.toContain(computerToken(config, OWNER, BOT, 1));
    const claude = computerSpec(config, { ...specTarget, profile: "agent", release: inspectProviderRelease("claude") });
    // How to start the locked CLI, and nothing secret: the sign-in stays in the home volume.
    expect(claude.body.Env).toEqual(expect.arrayContaining([
      "OWNBOT_AGENT_PROVIDER=claude", "OWNBOT_AGENT_ENTRY=/opt/ownbot/provider-runtime/claude", "OWNBOT_AGENT_KEY_ENV=ANTHROPIC_API_KEY",
    ]));
    const settings = JSON.parse(claude.body.Env.find((entry) => entry.startsWith("OWNBOT_AGENT_ENV="))!.slice("OWNBOT_AGENT_ENV=".length)) as string[];
    expect(settings).toEqual(expect.arrayContaining(["HOME=/opt/ownbot/provider-home", "DISABLE_TELEMETRY=1", "DISABLE_AUTOUPDATER=1"]));
    expect(claude.body.HostConfig.Mounts.map(({ Target, ReadOnly }) => [Target, ReadOnly])).toEqual([
      ["/workspace", false], ["/var/lib/ownbot-desktop", false], ["/opt/ownbot/provider-runtime", true], ["/opt/ownbot/provider-home", false],
    ]);
  });

  test("passes the locked sign-in file to the agent computer and includes it in the spec hash", () => {
    const release = inspectProviderRelease("antigravity")!;
    const spec = computerSpec(config, { ...specTarget, profile: "agent", release });
    expect(spec.body.Env).toContain(`OWNBOT_AGENT_SIGNED_IN_FILE=${release.signedInFile}`);
    expect(spec.specHash).not.toBe(computerSpec(config, { ...specTarget, profile: "agent", release: { ...release, signedInFile: undefined } }).specHash);
  });

  test("UID 1000, no capability, no new privileges, read-only rootfs, own volume and internal network, bounded, nothing published", () => {
    const spec = computerSpec(config, { ...specTarget, generation: 3 });
    const host = spec.body.HostConfig;
    expect(spec.body.User).toBe("1000:1000");
    expect(host).toMatchObject({
      CapDrop: ["ALL"], CapAdd: [], SecurityOpt: ["no-new-privileges:true"], Privileged: false, ReadonlyRootfs: true, Init: true,
      Memory: 2 * 1024 ** 3, MemorySwap: 2 * 1024 ** 3, NanoCpus: 2e9, PidsLimit: 2048, ShmSize: 256 * 1024 * 1024,
      PortBindings: {}, PublishAllPorts: false, IpcMode: "private", PidMode: "", UsernsMode: "", Devices: [],
      NetworkMode: resourceNames(config, BOT).network,
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
    });
    const names = resourceNames(config, BOT);
    expect(host.Mounts).toEqual([
      { Type: "volume", Source: names.volume, Target: "/workspace", ReadOnly: false },
      { Type: "volume", Source: names.browserProfile, Target: "/var/lib/ownbot-desktop", ReadOnly: false },
    ]);
    expect(host.Tmpfs["/opt/ownbot/desktop-run"]).toContain("uid=1001,gid=1001,mode=0711");
    expect(host.Tmpfs["/run/ownbot-terminal"]).toBe("rw,nosuid,nodev,noexec,size=1m,uid=1000,gid=1000,mode=0700");
    expect(host.Tmpfs["/tmp"]).toContain("noexec");
    expect(host.Tmpfs["/tmp"]).toContain("nosuid");
    expect(JSON.stringify(spec)).not.toContain("docker.sock");
    // No secret in the environment at all: the token goes on stdin at start (no environ, no inspect).
    expect(spec.body.Env).toEqual([
      "SANDBOX_MAX_SESSIONS=3", "SANDBOX_SHELL_ISOLATION=best-effort", "OWNBOT_MANAGED_DESKTOP=1", "HTTPS_PROXY=http://egress-proxy:4750", "HTTP_PROXY=http://egress-proxy:4750", "NO_PROXY=",
      `OWNBOT_BOT_ID=${BOT}`, "OWNBOT_GENERATION=3",
    ]);
    expect(host.Tmpfs["/tmp"]).toContain("size=256m");
    expect(spec.body).toMatchObject({ OpenStdin: true, StdinOnce: true, AttachStdin: true, Tty: false });
    expect(JSON.stringify(spec)).not.toContain(computerToken(config, OWNER, BOT, 3));
    expect(JSON.stringify(spec)).not.toContain(config.masterKey);
    expect(spec.body.Labels).toMatchObject({ [LABEL.managed]: "true", [LABEL.deployment]: "test", [LABEL.owner]: OWNER, [LABEL.bot]: BOT, [LABEL.generation]: "3", [LABEL.spec]: spec.specHash });
  });

  test("tokens differ by owner, bot and generation; the spec hash does not depend on the token", () => {
    const tokens = new Set([computerToken(config, OWNER, BOT, 1), computerToken(config, OWNER, BOT, 2), computerToken(config, STRANGER, BOT, 1), computerToken(config, OWNER, OTHER_BOT, 1)]);
    expect(tokens.size).toBe(4);
    expect(computerSpec(config, specTarget).specHash).toBe(computerSpec(config, { ...specTarget, generation: 2 }).specHash);
    expect(computerSpec(config, specTarget).specHash).not.toBe(computerSpec({ ...config, image: `sha256:${"d".repeat(64)}` }, specTarget).specHash);
  });

  test("the computer spec hashes are stable for existing tool and agent computers", () => {
    const tool = computerSpec(config, specTarget);
    const release = inspectProviderRelease("codex");
    const agentTarget = { ...specTarget, profile: "agent", release, webAccess: true, desktop: false } as const;
    const agent = computerSpec(config, agentTarget);
    expect({ tool: tool.specHash, agent: agent.specHash }).toMatchInlineSnapshot(`
      {
        "agent": "c903c6e3743ff35bbaea4fe2485b89bd66c88c0792c2c7df4f78c40442399558",
        "tool": "74aa56c6f5781b4124f98c454f9cac6fbd1e131c38b93d26f8a5bc19d133696d",
      }
    `);
    for (const [target, existing] of [[specTarget, tool], [agentTarget, agent]] as const) {
      const runc = computerSpec({ ...config, runtime: "runc" }, target);
      const runsc = computerSpec({ ...config, runtime: "runsc" }, { ...target, proxyAddress: "172.30.0.2" });
      expect(runc.body.HostConfig.Runtime).toBe("runc");
      expect(runc.specHash).toBe(existing.specHash);
      expect(runsc.body.HostConfig.Runtime).toBe("runsc");
      expect(runsc.specHash).not.toBe(existing.specHash);
    }
  });
});

function captureStartupEvents() {
  const events: Record<string, unknown>[] = [];
  onTestFinished(setLogger(createLogger({ sink: { write: ({ entry }) => { events.push({ ...entry }); } } })));
  return events;
}

test.each(["none", "namespace", "landlock", undefined] as const)("warns once for a fresh computer only when health reports none (%s)", async (shellIsolation) => {
  const warnings: Record<string, unknown>[] = [];
  onTestFinished(setLogger(createLogger({ sink: { write: ({ level, entry }) => {
    if (level === "warn") warnings.push(entry);
  } } })));
  const request = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/health")
    ? Response.json({ ready: true, guard: true, offline: true, proxy: true, workspace: true, shellIsolation })
    : Response.json({ active: false }));
  const computers = createComputerService({ config, engine: memoryEngine().engine, fetch: request, proxyReady: async () => true });
  expect((await computers.ensure(BOT, ensureOf(1, 1))).fresh).toBe(true);
  expect((await computers.ensure(BOT, ensureOf(1, 2))).fresh).toBe(false);
  expect(warnings).toEqual(shellIsolation === "none" ? [
    { event: "supervisor.shell_isolation_unavailable", botId: BOT, generation: 1 },
  ] : []);
});

test("a private member computer fails closed without a registered runsc runtime", async () => {
  const { engine, containers } = memoryEngine();
  engine.hasRunsc = async () => false;
  const computers = createComputerService({ config, engine, proxyReady: async () => true });
  await expect(computers.ensure(BOT, { ...ensureOf(1, 1), memberComputer: true })).rejects.toMatchObject({ code: "unavailable" });
  expect(containers.size).toBe(0);
});

test.each(OwnerGatewayProviderSchema.options)("a member's model-gateway computer starts %s without the owner home", async (id) => {
  const { engine, containers, volumes } = memoryEngine({ firewall: true });
  const release = PROVIDER_RELEASES.find((candidate) => candidate.id === id)!;
  const provider = providerVolumeNames(config.deployment, release);
  volumes.set(provider.home, providerVolumeLabels(config.deployment, release.id, "home"));
  volumes.set(provider.runtime, providerVolumeLabels(config.deployment, release.id, "runtime"));
  engine.hasRunsc = async () => true;
  const health = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/health")
    ? Response.json({ ready: true, guard: true, offline: true, proxy: true, workspace: true, shellIsolation: "namespace" })
    : Response.json({ active: false }));
  const computers = createComputerService({ ...DESKTOP_UP, config, engine, fetch: health, proxyReady: async () => true });
  const ref = await computers.ensure(BOT, { ...ensureOf(1, 1, STRANGER), memberComputer: true, modelGateway: true,
    profile: "agent", agentProvider: release.id, skills: emptySkillSnapshot(release.id) });
  const body = (containers.get(ref.providerRef)!.spec as ComputerSpec).body;
  expect(body.Env).toContain("OWNBOT_AGENT_MODEL_GATEWAY=1");
  expect(body.HostConfig.Mounts.some(({ Source }) => Source === provider.home)).toBe(false);
});

test.each(["owner", "member", "shared"] as const)("the %s gateway computer selects the permitted Claude release", async (kind) => {
  const { engine, containers, volumes } = memoryEngine({ firewall: true });
  const pin = inspectProviderRelease("claude")!;
  const update = { ...pin, version: "2.1.351" };
  engine.hasRunsc = async () => true;
  for (const release of [pin, update]) {
    const { runtime } = providerVolumeNames(config.deployment, release);
    volumes.set(runtime, providerVolumeLabels(config.deployment, release.id, "runtime"));
  }
  const resolveProviderRuntime = vi.fn(async (_id: string, version?: string) => version === pin.version ? pin : update);
  const computers = createComputerService({ ...DESKTOP_UP, config, engine, proxyReady: async () => true,
    ready: async () => ComputerHealthSchema.parse({ ready: true, guard: true, offline: true, proxy: true, workspace: true, shellIsolation: "namespace" }),
    resolveProviderRuntime });
  const request = { ...ensureOf(1, 1), modelGateway: true, profile: "agent", agentProvider: "claude",
    skills: emptySkillSnapshot("claude"), ...(kind === "member" ? { memberComputer: true } : {}),
    ...(kind === "shared" ? { sharedWorkspace: true } : {}) } satisfies EnsureRequest;
  if (kind !== "owner") {
    await expect(computers.ensure(BOT, { ...request, agentVersion: update.version })).rejects.toMatchObject({ code: "provider_private_only" });
  }
  const ref = await computers.ensure(BOT, request);
  expect(ref.agentVersion).toBe(kind === "owner" ? update.version : pin.version);
  const body = (containers.get(ref.providerRef)!.spec as ComputerSpec).body;
  expect(body.Env).toContain("OWNBOT_AGENT_MODEL_GATEWAY=1");
  expect(body.HostConfig.Mounts.some(({ Source }) => Source === providerVolumeNames(config.deployment, pin).home)).toBe(false);
});

test("a gateway member gets a pinned-version refusal if only an updated CLI is installed", async () => {
  const { engine } = memoryEngine();
  const pin = inspectProviderRelease("claude")!;
  engine.hasRunsc = async () => true;
  const resolveProviderRuntime = vi.fn(async (_id: string, version?: string) =>
    version === undefined ? { ...pin, version: "2.1.351" } : undefined);
  const computers = createComputerService({ config, engine, proxyReady: async () => true, resolveProviderRuntime });
  await expect(computers.ensure(BOT, { ...ensureOf(1, 1), modelGateway: true, memberComputer: true,
    profile: "agent", agentProvider: "claude", skills: emptySkillSnapshot("claude") }))
    .rejects.toMatchObject({ code: "provider_pin_not_installed" });
  expect(resolveProviderRuntime).toHaveBeenCalledWith("claude", pin.version);
});

test("the member computer spec hashes its required runtime and selects the namespace jail on runsc", () => {
  const target = { ...specTarget, memberComputer: true, proxyAddress: "172.30.0.2" };
  const runsc = computerSpec(config, target);
  const runc = computerSpec({ ...config, memberRuntime: "runc" }, target);
  expect(runsc.body.HostConfig.Runtime).toBe("runsc");
  expect(runsc.body.Env).toContain("SANDBOX_SHELL_ISOLATION=required");
  expect(runsc.body.Env).toContain("SANDBOX_SHELL_JAIL=namespace");
  expect(runc.body.HostConfig.Runtime).toBe("runc");
  expect(runc.body.Env).toContain("SANDBOX_SHELL_ISOLATION=required");
  expect(runc.specHash).not.toBe(runsc.specHash);
});

test("startup logs only phase durations and identifiers once across reuse", async () => {
  const events = captureStartupEvents();
  let tick = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => tick++);
  onTestFinished(() => { clock.mockRestore(); });
  const computers = service(memoryEngine().engine);
  await computers.ensure(BOT, ensureOf(1, 1), { desktop: true });
  await computers.ensure(BOT, ensureOf(1, 2), { desktop: true });
  for (const entry of events) {
    for (const [key, value] of Object.entries(entry)) {
      if (key.endsWith("Ms")) {
        expect(Number.isInteger(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
      }
    }
  }
  const id = { botId: BOT, generation: 1 };
  const duration = expect.any(Number);
  expect(events.filter(({ event }) => event === "supervisor.computer_started" || event === "supervisor.desktop_attached")).toStrictEqual([
    { event: "supervisor.desktop_attached", ...id, desktopMs: duration },
    { event: "supervisor.computer_started", ...id, fresh: true, proxyMs: duration, volumesMs: duration,
      containerMs: duration, readyMs: duration, totalMs: duration },
  ]);
});

test("a desktop requested at boot starts once per boot with a distinct key and keeps its scoped profile across stops", async () => {
  const memory = memoryEngine();
  const computers = service(memory.engine);
  const names = resourceNames(config, BOT);
  const provisioned = await computers.ensure(BOT, ensureOf(1, 1), { desktop: true });
  await computers.ensure(BOT, ensureOf(1, 2), { desktop: true });
  expect(memory.calls.filter((call) => call === `startDesktop ${names.container}`)).toHaveLength(1);
  expect(memory.containers.get(names.container)?.desktopStdin).toBe(desktopKey(provisioned.token));
  expect(desktopKey(provisioned.token)).not.toBe(provisioned.token);
  await computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 2 });
  expect(memory.volumes.get(names.browserProfile)).toMatchObject({ [LABEL.owner]: OWNER, [LABEL.bot]: BOT, [LABEL.kind]: "browser-profile" });
  await expect(computers.ensure(BOT, ensureOf(2, 3, STRANGER))).rejects.toMatchObject({ code: "conflict" });
});

test("a headless provider catalog computer keeps its proxy and starts a fresh runtime for desktop use", async () => {
  const memory = memoryEngine();
  const names = resourceNames(config, BOT);
  const health = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
    ready: true, guard: true, offline: true, proxy: true, workspace: true,
    ...(memory.containers.get(names.container)?.desktopStdin ? { desktop: true } : {}),
  }));
  try {
    const computers = createComputerService({ ...DESKTOP_UP, config, engine: memory.engine, proxyReady: async () => true });
    const catalog = await computers.ensure(BOT, ensureOf(1, 1), { desktop: false });
    expect(memory.calls).not.toContain(`startDesktop ${names.container}`);
    expect(memory.containers.get(names.proxy)?.running).toBe(true);
    expect((memory.containers.get(names.container)?.spec as ComputerSpec).body.Env)
      .toContain("HTTPS_PROXY=http://egress-proxy:4750");
    expect((memory.containers.get(names.container)?.spec as ComputerSpec).body.Env)
      .not.toContain("OWNBOT_MANAGED_DESKTOP=1");

    const lazy = await computers.ensure(BOT, ensureOf(1, 2));
    expect(lazy.specHash).not.toBe(catalog.specHash);
    // The desktop-capable computer is a different spec, and its desktop waits for first use.
    expect(memory.calls).not.toContain(`startDesktop ${names.container}`);
    expect((memory.containers.get(names.container)?.spec as ComputerSpec).body.Env).toContain("OWNBOT_MANAGED_DESKTOP=1");
    expect(health).toHaveBeenCalledTimes(2);
  } finally {
    health.mockRestore();
  }
});

test("a failed desktop launch removes both containers before returning unavailable", async () => {
  const memory = memoryEngine({ desktopStarts: false });
  await expect(service(memory.engine).ensure(BOT, ensureOf(1, 1), { desktop: true })).rejects.toMatchObject({ code: "unavailable" });
  expect(memory.containers.size).toBe(0);
});

test("a bot computer starts without its desktop but can run one", async () => {
  const memory = memoryEngine();
  const ready = vi.fn(async () => true);
  const computers = service(memory.engine, ready);
  const names = resourceNames(config, BOT);
  await computers.ensure(BOT, ensureOf(1, 1));
  expect(memory.calls).not.toContain(`startDesktop ${names.container}`);
  expect((memory.containers.get(names.container)?.spec as ComputerSpec).body.Env).toContain("OWNBOT_MANAGED_DESKTOP=1");
  expect(ready).toHaveBeenCalledWith(expect.any(String), expect.any(Number), expect.any(AbortSignal), false, false);
});

test("a desktop that never attaches at boot removes both containers before returning unavailable", async () => {
  const memory = memoryEngine();
  const computers = createComputerService({ config, engine: memory.engine, ready: async () => true, proxyReady: async () => true,
    attachDesktop: async () => false });
  await expect(computers.ensure(BOT, ensureOf(1, 1), { desktop: true })).rejects.toMatchObject({ code: "unavailable" });
  expect(memory.containers.size).toBe(0);
});

test("a graceful stop closes the browser only when a desktop was started", async () => {
  const memory = memoryEngine();
  const closeBrowser = vi.fn(async () => true);
  const engine = { ...memory.engine, closeBrowser };
  const computers = createComputerService({ config, engine, ready: async () => true, proxyReady: async () => true,
    attachDesktop: async () => true, desktopAttached: async () => false });
  await computers.ensure(BOT, ensureOf(1, 1));
  await computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 2, graceful: true });
  expect(closeBrowser).not.toHaveBeenCalled();
});

test("the first desktop operation starts the desktop once, and a refused operation never starts it", async () => {
  const { engine, calls } = memoryEngine();
  const computers = service(engine);
  const now = 1_800_000_000_000;
  const userId = "33333333-3333-4333-8333-333333333333";
  const ownerKey = createHash("sha256").update(`ownbot.owner.v1|${config.deployment}|${userId}|${BOT}`).digest("hex");
  const computer = await computers.ensure(BOT, ensureOf(1, 1, ownerKey));
  const names = resourceNames(config, BOT);
  let attached = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const attach = vi.fn(async (_origin: string, token: string) => {
    await gate;
    attached = token === computer.token;
    return attached;
  });
  const screens = createSupervisorScreens(config, engine, "screen-key".repeat(4), () => now, undefined,
    { probe: async () => attached, attach });
  const operation = { command: "observe" } as const;
  const sign = (operationId: string) => {
    const authority = { userId, botId: BOT, generation: 1, fence: 1, operationId, runId: OTHER_BOT, issuedAt: now, expiresAt: now + 20_000 };
    return { authority, operation, signature: signDesktopOperation(desktopKey(computer.token), authority, operation) };
  };
  const upstream = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", upstream);
  try {
    const forged = { ...sign("55555555-5555-4555-8555-555555555555"), signature: "0".repeat(64) };
    expect(await screens.operation(BOT, forged, new AbortController().signal)).toBeNull();
    expect(calls).not.toContain(`startDesktop ${names.container}`);

    const first = screens.operation(BOT, sign("66666666-6666-4666-8666-666666666666"), new AbortController().signal);
    const second = screens.operation(BOT, sign("77777777-7777-4777-8777-777777777777"), new AbortController().signal);
    // Both callers wait on the same start; neither reaches the computer before the desktop attaches.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(upstream).not.toHaveBeenCalled();
    release();
    await Promise.all([first, second]);
    expect(calls.filter((call) => call === `startDesktop ${names.container}`)).toHaveLength(1);
    expect(attach).toHaveBeenCalledOnce();
    expect(upstream).toHaveBeenCalled();

    await screens.operation(BOT, sign("88888888-8888-4888-8888-888888888888"), new AbortController().signal);
    expect(calls.filter((call) => call === `startDesktop ${names.container}`)).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("a desktop operation is refused when the desktop cannot attach", async () => {
  const events = captureStartupEvents();
  const { engine, calls } = memoryEngine();
  const computers = service(engine);
  const now = 1_800_000_000_000;
  const userId = "33333333-3333-4333-8333-333333333333";
  const ownerKey = createHash("sha256").update(`ownbot.owner.v1|${config.deployment}|${userId}|${BOT}`).digest("hex");
  const computer = await computers.ensure(BOT, ensureOf(1, 1, ownerKey));
  const screens = createSupervisorScreens(config, engine, "screen-key".repeat(4), () => now, undefined,
    { probe: async () => false, attach: async () => false });
  const operation = { command: "observe" } as const;
  const authority = { userId, botId: BOT, generation: 1, fence: 1, operationId: OTHER_BOT, runId: OTHER_BOT, issuedAt: now, expiresAt: now + 20_000 };
  const upstream = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", upstream);
  try {
    const envelope = { authority, operation, signature: signDesktopOperation(desktopKey(computer.token), authority, operation) };
    expect(await screens.operation(BOT, envelope, new AbortController().signal)).toBeNull();
    expect(events.filter(({ event }) => event === "supervisor.desktop_not_ready")).toStrictEqual([
      { event: "supervisor.desktop_not_ready", botId: BOT, generation: 1, desktopMs: 0 },
    ]);
    expect(calls).toContain(`startDesktop ${resourceNames(config, BOT).container}`);
    expect(upstream).not.toHaveBeenCalled();
    // The computer retires once idle; until then a later operation fails without starting another desktop.
    const retry = { ...authority, operationId: BOT };
    expect(await screens.operation(BOT, { authority: retry, operation, signature: signDesktopOperation(desktopKey(computer.token), retry, operation) },
      new AbortController().signal)).toBeNull();
    expect(calls.filter((call) => call.startsWith("startDesktop "))).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("conditional viewing and relay leave a command-only desktop off", async () => {
  const { engine, containers, calls } = memoryEngine();
  const computers = service(engine);
  const computer = await computers.ensure(BOT, ensureOf(1, 1));
  const instance = containers.get(computer.providerRef)!.instance;
  const key = "screen-key".repeat(4);
  let now = 1_800_000_000_000;
  let attached = false;
  const probe = vi.fn(async () => attached);
  const screens = createSupervisorScreens(config, engine, key, () => now, undefined, { probe });
  const scope = { userId: OTHER_BOT, botId: BOT, ownerKey: OWNER, sessionId: BOT, generation: 1, expiresAt: now + 20_000 };
  const auth = (claim: ScreenClaims) => `Bearer ${signScreenToken(key, claim)}`;
  const view = { ...scope, purpose: "view-if-attached" } as const;
  expect(await screens.mode(BOT, auth({ ...scope, purpose: "instance" }))).toEqual({ instance });
  expect(probe).not.toHaveBeenCalled();
  expect(await screens.mode(BOT, auth(view))).toEqual({ desktopAttached: false });
  expect(probe).toHaveBeenCalledExactlyOnceWith(expect.any(String), 250);
  probe.mockRejectedValueOnce(new Error("probe unreachable"));
  expect(await screens.mode(BOT, auth(view))).toEqual({ desktopAttached: false });
  attached = true;
  expect(await screens.mode(BOT, auth(view))).toEqual({ instance });
  attached = false;
  expect(await screens.mode(BOT, auth(view))).toEqual({ desktopAttached: false });
  const result = await screens.asset(BOT, auth({ ...scope, instance, purpose: "relay", mode: "view" }), "embed.html", new AbortController().signal);
  expect(result).toBeNull();
  expect(await screens.mode(BOT, auth({ ...scope, instance, purpose: "renew" }))).toBeNull();
  expect(calls.filter((call) => call.startsWith("startDesktop "))).toEqual([]);
  now = scope.expiresAt;
  expect(await screens.mode(BOT, auth(view))).toBeNull();
});

test("concurrent explicit opens share one start and a legacy view starts an off desktop", async () => {
  const { engine, calls } = memoryEngine();
  const computers = service(engine);
  await computers.ensure(BOT, ensureOf(1, 1));
  const key = "screen-key".repeat(4);
  const now = 1_800_000_000_000;
  function barrier() {
    let release!: () => void;
    const reached = new Promise<void>((resolve) => { release = resolve; });
    return { reached, release };
  }
  const started = barrier();
  const finish = barrier();
  const secondTargetChecked = barrier();
  let secondChecks = 0;
  let openingSecond = false;
  let attached = false;
  const attach = vi.fn(async () => {
    started.release();
    await finish.reached;
    attached = true;
    return true;
  });
  const screens = createSupervisorScreens(config, engine, key, () => now, () => {
    if (openingSecond && ++secondChecks === 2) secondTargetChecked.release();
    return false;
  }, { probe: async () => attached, attach });
  const scope = { userId: OTHER_BOT, botId: BOT, ownerKey: OWNER, generation: 1, expiresAt: now + 20_000 };
  const open = (sessionId: string) => screens.mode(BOT, `Bearer ${signScreenToken(key, { ...scope, sessionId, purpose: "session", action: "view" })}`);
  const first = open(BOT);
  await started.reached;
  openingSecond = true;
  const second = open(OTHER_BOT);
  await secondTargetChecked.reached;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const startsWhileWaiting = attach.mock.calls.length;
  finish.release();
  expect(startsWhileWaiting).toBe(1);
  const result = await first;
  expect(result).toEqual({ instance: expect.any(String) });
  expect(await second).toEqual(result);
  expect(attach).toHaveBeenCalledOnce();
  // A desktop that exited is not started again in the same computer: it retires once idle.
  attached = false;
  expect(await open(BOT)).toBeNull();
  expect(attach).toHaveBeenCalledOnce();
  expect(calls.filter((call) => call.startsWith("startDesktop "))).toHaveLength(1);
});

test("screen mode and relay enforce purpose, owner, bot, generation, boot and active control", async () => {
  const { engine, containers } = memoryEngine();
  const computers = service(engine);
  const computer = await computers.ensure(BOT, ensureOf(1, 1));
  const key = "screen-key".repeat(4);
  const now = 1_800_000_000_000;
  const screens = createSupervisorScreens(config, engine, key, () => now, undefined, DESKTOP_READY);
  const app = createSupervisorApp({ token: TOKEN, computers, healthy: async () => true, screens });
  const scope = {
    userId: OTHER_BOT, botId: BOT,
    ownerKey: OWNER, sessionId: "44444444-4444-4444-8444-444444444444", generation: 1, expiresAt: now + 20_000,
  };
  const mode = (claim: ScreenClaims, pathBot = BOT) => app.request(`/computers/${pathBot}/screen-mode`, {
    method: "POST", headers: { authorization: `Bearer ${signScreenToken(key, claim)}` },
  });
  const asset = (claim: ScreenClaims) => app.request(`/computers/${BOT}/screen?asset=embed.html`, {
    headers: { authorization: `Bearer ${signScreenToken(key, claim)}` },
  });
  const control = { ...scope, instance: containers.get(computer.providerRef)!.instance, purpose: "session", action: "control" } as const;
  for (const denied of [
    await mode(control, OTHER_BOT), await mode({ ...control, ownerKey: STRANGER }),
    await mode({ ...control, generation: 2 }), await mode({ ...control, expiresAt: now }),
    await app.request(`/computers/${BOT}/screen-mode`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } }),
  ]) expect(denied.status).toBe(404);
  const activated = await mode(control);
  expect(activated.status).toBe(200);
  const instance = ((await activated.json()) as { instance: string }).instance;
  const relay = { ...scope, purpose: "relay", mode: "control", instance } as const;
  const upstream = vi.fn(async () => new Response("<html>view</html>", {
    headers: { "set-cookie": "upstream=1", location: "http://untrusted", "clear-site-data": '"*"' },
  }));
  vi.stubGlobal("fetch", upstream);
  try {
    expect((await mode(relay)).status).toBe(404);
    const renew = { ...scope, instance, purpose: "renew", expiresAt: now + 30_000 } as const;
    expect((await mode(renew)).status).toBe(200);
    expect((await mode({ ...renew, sessionId: OTHER_BOT })).status).toBe(404);
    expect((await asset(renew)).status).toBe(404);
    expect((await asset(control)).status).toBe(404);
    expect((await asset({ ...relay, instance: "a".repeat(64) })).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
    const response = await asset(relay);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<html>view</html>");
    for (const header of ["set-cookie", "location", "clear-site-data"]) expect(response.headers.has(header)).toBe(false);
    expect((await mode({ ...control, action: "release" })).status).toBe(200);
    expect((await mode(renew)).status).toBe(404);
    expect((await asset(relay)).status).toBe(404);
    expect((await asset({ ...relay, mode: "view" })).status).toBe(200);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("teaching uses one live screen lease and discards captures on expiry and release", async () => {
  const { engine, containers } = memoryEngine();
  const computers = service(engine);
  const computer = await computers.ensure(BOT, ensureOf(1, 1));
  const instance = containers.get(computer.providerRef)!.instance;
  const key = "screen-key".repeat(4);
  let now = 1_800_000_000_000;
  const screens = createSupervisorScreens(config, engine, key, () => now, undefined, DESKTOP_READY);
  const app = createSupervisorApp({ token: TOKEN, computers, healthy: async () => true, screens });
  const scope = { userId: OTHER_BOT, botId: BOT, ownerKey: OWNER, sessionId: BOT, generation: 1, expiresAt: now + 20_000 };
  const signedPost = (route: string, claim: ScreenClaims) => app.request(`/computers/${BOT}/${route}`, {
    method: "POST", headers: { authorization: `Bearer ${signScreenToken(key, claim)}` },
  });
  const control = { ...scope, instance, purpose: "session", action: "control" } as const;
  expect((await signedPost("screen-mode", control)).status).toBe(200);
  const id = "44444444-4444-4444-8444-444444444444";
  const start = { ...scope, instance, purpose: "teach", capture: { id, action: "start" } } as const;
  const commands: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.pathname).toBe("/teach");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${computer.token}`);
    commands.push(JSON.parse(String(init.body)));
    return Response.json({ status: "ok" });
  }));
  try {
    expect((await signedPost("teach", control)).status).toBe(404);
    expect((await signedPost("teach", { ...start, ownerKey: STRANGER })).status).toBe(404);
    expect((await signedPost("teach", { ...start, sessionId: OTHER_BOT })).status).toBe(404);
    expect((await signedPost("teach", { ...start, generation: 2 })).status).toBe(404);
    expect((await signedPost("teach", { ...start, instance: "f".repeat(64) })).status).toBe(404);
    expect(commands).toEqual([]);
    expect(await (await signedPost("teach", start)).json()).toEqual({ status: "ok" });
    expect(screens.inUse(OWNER, 1, "idle")).toBe(true);
    expect(screens.inUse(STRANGER, 1, "idle")).toBe(false);
    expect(await (await signedPost("teach", { ...start, capture: { ...start.capture, id: OTHER_BOT } })).json()).toEqual({ status: "busy" });
    expect((await signedPost("teach", { ...start, capture: { action: "stop", id: OTHER_BOT } })).status).toBe(404);
    const duration = TEACH_DURATION_MS;
    for (const advance of [10_000, 100_000, 100_000, duration - 210_000]) {
      now += advance;
      expect((await signedPost("screen-mode", { ...scope, instance, purpose: "renew", expiresAt: now + 120_000 })).status).toBe(200);
    }
    const expiresAt = now + 20_000;
    expect(await (await signedPost("teach", { ...start, expiresAt, capture: { id: OTHER_BOT, action: "start" } })).json()).toEqual({ status: "ok" });
    expect((await signedPost("screen-mode", { ...control, expiresAt, action: "release" })).status).toBe(200);
    expect((await signedPost("teach", { ...start, expiresAt, capture: { action: "stop", id: OTHER_BOT } })).status).toBe(404);
    expect(commands).toEqual([
      { id, action: "start" }, { id, action: "discard" },
      { id: OTHER_BOT, action: "start" }, { id: OTHER_BOT, action: "discard" },
    ]);
  } finally {
    screens.revokeControl(OWNER);
    vi.unstubAllGlobals();
  }
});

test("protected input is sealed for the desktop and cannot be replayed or used after release", async () => {
  const { engine, containers } = memoryEngine();
  const computers = service(engine);
  const computer = await computers.ensure(BOT, ensureOf(1, 1));
  const instance = containers.get(computer.providerRef)!.instance;
  const key = "screen-key".repeat(4);
  const now = 1_800_000_000_000;
  const screens = createSupervisorScreens(config, engine, key, () => now, undefined, DESKTOP_READY);
  const app = createSupervisorApp({ token: TOKEN, computers, healthy: async () => true, screens });
  const scope = { userId: OTHER_BOT, botId: BOT, ownerKey: OWNER, sessionId: BOT, generation: 1, expiresAt: now + 20_000, instance };
  const id = "44444444-4444-4444-8444-444444444444";
  const requestId = crypto.randomUUID();
  const secret = "protected-browser-385731";
  const sealed = sealTeachInput(key, id, requestId, secret);
  const claim = { ...scope, id, requestId, purpose: "teach-input" } as const;
  const post = (route: string, claims: ScreenClaims, body?: object) => app.request(`/computers/${BOT}/${route}`, {
    method: "POST", headers: { authorization: `Bearer ${signScreenToken(key, claims)}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const control = { ...scope, purpose: "session", action: "control" } as const;
  const upstream = vi.fn(async (url: URL, init: RequestInit) => {
    if (url.pathname === "/teach/protected-input") {
      expect(String(init.body)).not.toContain(secret);
      const payload = JSON.parse(String(init.body));
      expect(payload.id).toBe(id);
      expect(openTeachInput(desktopKey(computer.token), id, null, payload.sealed)).toBe(secret);
    }
    return Response.json({ status: "ok" });
  });
  vi.stubGlobal("fetch", upstream);
  try {
    expect((await post("screen-mode", control)).status).toBe(200);
    expect((await post("teach/protected-input", claim, { sealed })).status).toBe(404);
    expect((await post("teach", { ...scope, purpose: "teach", capture: { id, action: "start" } })).status).toBe(200);
    expect((await post("teach/protected-input", { ...claim, sessionId: OTHER_BOT }, { sealed })).status).toBe(404);
    expect(await (await post("teach/protected-input", { ...claim, requestId: crypto.randomUUID() }, { sealed })).json()).toEqual({ status: "unavailable" });
    expect(await (await post("teach/protected-input", claim, { sealed })).json()).toEqual({ status: "ok" });
    expect(await (await post("teach/protected-input", claim, { sealed })).json()).toEqual({ status: "refused" });
    expect((await post("screen-mode", { ...control, action: "release" })).status).toBe(200);
    expect((await post("teach/protected-input", claim, { sealed })).status).toBe(404);
    expect(upstream.mock.calls.filter(([url]) => url.pathname === "/teach/protected-input")).toHaveLength(1);
  } finally {
    screens.revokeControl(OWNER);
    vi.unstubAllGlobals();
  }
});

test("the file relay binds the operation and decoded path to the signed owner and generation", async () => {
  const { engine } = memoryEngine();
  const computers = service(engine);
  const key = "screen-key".repeat(4);
  const now = 1_800_000_000_000;
  const userId = "33333333-3333-4333-8333-333333333333";
  const ownerKey = createHash("sha256").update(`ownbot.owner.v1|${config.deployment}|${userId}|${BOT}`).digest("hex");
  await computers.ensure(BOT, ensureOf(1, 1, ownerKey));
  const screens = createSupervisorScreens(config, engine, key, () => now, undefined, DESKTOP_READY);
  const app = createSupervisorApp({ token: TOKEN, computers, healthy: async () => true, screens });
  const path = "folder/file + %.bin";
  const instance = (await engine.inspectContainer(resourceNames(config, BOT).container))!.instance;
  const claim = {
    purpose: "owner-file", userId, botId: BOT, ownerKey, generation: 1, instance, operation: "download",
    pathHash: ownerFilePathHash(path), sessionId: OTHER_BOT, expiresAt: now + 20_000,
  } as const;
  const request = (capability: ScreenClaims, target = path, operation = "download") =>
    app.request(`/computers/${BOT}/files/${operation}?${new URLSearchParams({ path: target })}`, {
      headers: { authorization: `Bearer ${signScreenToken(key, capability)}` },
    });
  const upstream = vi.fn(async () => new Response(Uint8Array.of(0, 255)));
  vi.stubGlobal("fetch", upstream);
  try {
    expect((await request(claim, "other")).status).toBe(404);
    expect((await request(claim, path, "list")).status).toBe(404);
    expect((await request({ ...claim, userId: OTHER_BOT })).status).toBe(404);
    expect((await request({ ...claim, generation: 2 })).status).toBe(404);
    expect((await request({ ...claim, expiresAt: now })).status).toBe(404);
    for (const escape of ["/team/shared/file.txt", "../team/shared/file.txt", `../team/bots/${OTHER_BOT}/file.txt`]) {
      expect((await request({ ...claim, pathHash: ownerFilePathHash(escape) }, escape)).status).toBe(404);
    }
    expect(upstream).not.toHaveBeenCalled();
    expect((await request(claim)).status).toBe(200);
    expect(upstream).toHaveBeenCalledExactlyOnceWith(new URL("http://172.30.0.2:4100/v1/owner-files/download"), expect.objectContaining({
      method: "POST", body: JSON.stringify({ path }),
    }));
  } finally {
    vi.unstubAllGlobals();
  }
});

test("parity supervisor relays only a current screenshot claim and keeps its bytes out of logs", async () => {
  const { engine, containers } = memoryEngine();
  const computers = service(engine);
  const computer = await computers.ensure(BOT, ensureOf(1, 1));
  const key = "screen-key".repeat(4);
  const now = 1_800_000_000_000;
  const screens = createSupervisorScreens(config, engine, key, () => now, undefined, DESKTOP_READY);
  const log = vi.fn();
  const app = createSupervisorApp({ token: TOKEN, computers, healthy: async () => true, screens, log });
  const claim = {
    userId: OTHER_BOT, botId: BOT, ownerKey: OWNER, generation: 1, instance: containers.get(computer.providerRef)!.instance,
    sessionId: BOT, purpose: "screenshot", expiresAt: now + 10_000,
  } as const;
  const capture = (authority: ScreenClaims) => app.request(`/computers/${BOT}/screenshot`, {
    method: "POST", headers: { authorization: `Bearer ${signScreenToken(key, authority)}` },
  });
  const pixels = Buffer.from("unique-screen-pixels");
  const upstream = vi.fn(async () => new Response(pixels, { headers: { "content-type": "image/jpeg" } }));
  vi.stubGlobal("fetch", upstream);
  try {
    for (const stale of [{ generation: 2 }, { instance: STRANGER }, { userId: BOT }, { expiresAt: now }]) {
      expect((await capture({ ...claim, ...stale })).status).toBe(404);
    }
    expect(upstream).not.toHaveBeenCalled();
    const frame = await capture(claim);
    expect(frame.status).toBe(200);
    expect(Buffer.from(await frame.arrayBuffer())).toEqual(pixels);
    expect(upstream).toHaveBeenCalledExactlyOnceWith(new URL("http://172.30.0.2:4100/v1/screenshot"), expect.objectContaining({ method: "POST" }));
    expect(log).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

test("parity upload passes raw bytes only for the matching live lease and aborts on expiry", async () => {
  const { engine, containers } = memoryEngine();
  const computers = service(engine);
  const computer = await computers.ensure(BOT, ensureOf(1, 1));
  const key = "screen-key".repeat(4);
  const start = 1_800_000_000_000;
  let now = start;
  const screens = createSupervisorScreens(config, engine, key, () => now, undefined, DESKTOP_READY);
  const app = createSupervisorApp({ token: TOKEN, computers, healthy: async () => true, screens });
  const scope = {
    userId: OTHER_BOT, botId: BOT, ownerKey: OWNER, generation: 1, instance: containers.get(computer.providerRef)!.instance,
    sessionId: BOT, expiresAt: start + 5_000,
  };
  const path = "dir/bytes + %.bin";
  const bytes = Uint8Array.of(0, 255, 10);
  const upload = { ...scope, purpose: "owner-upload", pathHash: ownerFilePathHash(path), sizeBytes: bytes.length } as const;
  const post = (route: string, claim: ScreenClaims, body?: Uint8Array<ArrayBuffer>, contentLength = bytes.length) =>
    app.request(`/computers/${BOT}/${route}`, {
      method: "POST", body, headers: { authorization: `Bearer ${signScreenToken(key, claim)}`,
        ...(body ? { "x-ownbot-upload-size": String(contentLength) } : {}) },
    });
  const route = `files/upload?${new URLSearchParams({ path })}`;
  const controller = { ...scope, purpose: "session", action: "control" } as const;
  let entered!: () => void;
  const relaying = new Promise<void>((resolve) => { entered = resolve; });
  const upstream = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.pathname).toBe("/v1/owner-files/upload");
    const headers = new Headers(init.headers);
    expect(headers.get("x-ownbot-path")).toBe(Buffer.from(path).toString("base64url"));
    expect(headers.get("x-ownbot-upload-size")).toBe(String(bytes.length));
    expect(headers.get("content-length")).toBeNull();
    expect(headers.get("x-ownbot-expires-at")).toBe(String(scope.expiresAt));
    expect(new Uint8Array(await new Response(init.body).arrayBuffer())).toEqual(bytes);
    entered();
    return new Promise<Response>((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
  });
  vi.stubGlobal("fetch", upstream);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    expect((await post("screen-mode", controller)).status).toBe(200);
    for (const wrong of [{ sessionId: OTHER_BOT }, { pathHash: ownerFilePathHash("wrong") }, { sizeBytes: 0 }]) {
      expect((await post(route, { ...upload, ...wrong }, bytes)).status).toBe(404);
    }
    expect((await post(route, upload, bytes, 25_000_001)).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
    const pending = post(route, upload, bytes);
    await relaying;
    now = scope.expiresAt;
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await pending).status).toBe(404);
    expect((await post(route, upload, bytes)).status).toBe(404);
    expect(upstream).toHaveBeenCalledOnce();
  } finally {
    screens.revokeControl(OWNER);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

test("the takeover inbox lists only live takeovers for the signed owner and removes answered or cancelled entries", async () => {
  const { engine } = memoryEngine();
  const computers = service(engine);
  const key = "screen-key".repeat(4);
  const now = 1_800_000_000_000;
  const userId = "33333333-3333-4333-8333-333333333333";
  const ownerKey = createHash("sha256").update(`ownbot.owner.v1|${config.deployment}|${userId}|${BOT}`).digest("hex");
  const computer = await computers.ensure(BOT, ensureOf(1, 1, ownerKey));
  const screens = createSupervisorScreens(config, engine, key, () => now, undefined, DESKTOP_READY);
  const app = createSupervisorApp({ token: TOKEN, computers, healthy: async () => true, screens });
  const list = (claim: ScreenClaims) => app.request("/screen-takeovers", {
    method: "POST", headers: { authorization: `Bearer ${signScreenToken(key, claim)}` },
  });
  const listClaim = { purpose: "takeover-list", userId, expiresAt: now + 10_000 } as const;
  const operationId = "44444444-4444-4444-8444-444444444444";
  const scope = { userId, botId: BOT, ownerKey, generation: 1, sessionId: operationId, expiresAt: now + 20_000 };
  const instance = (await engine.inspectContainer(computer.providerRef))!.instance;
  const action = { ...scope, instance, purpose: "session", action: "done", takeoverId: operationId } as const;
  const operation = { command: "takeover" } as const;
  const authority = { userId, botId: BOT, generation: 1, fence: 1, operationId, runId: OTHER_BOT, issuedAt: now, expiresAt: now + 20_000 };
  const envelope = { authority, operation, signature: signDesktopOperation(desktopKey(computer.token), authority, operation) };
  const cancellation = new AbortController();
  let acknowledged!: () => void;
  const upstream = new Promise<void>((resolve) => { acknowledged = resolve; });
  vi.stubGlobal("fetch", vi.fn(async () => {
    acknowledged();
    return Response.json({ ok: true });
  }));
  try {
    const reply = screens.operation(BOT, envelope, cancellation.signal);
    await upstream;
    // Let the supervisor consume the acknowledgement and register its pending operation.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await list(action)).status).toBe(404);
    expect((await list({ ...listClaim, expiresAt: now })).status).toBe(404);
    expect(await (await list({ ...listClaim, userId: OTHER_BOT })).json()).toEqual({ items: [] });
    expect(await (await list(listClaim)).json()).toEqual({ items: [{ botId: BOT, generation: 1, takeoverId: operationId }] });
    expect(screens.inUse(ownerKey, 1, "idle")).toBe(true);
    expect(screens.inUse(ownerKey, 1, "owner")).toBe(true);
    expect(await screens.mode(BOT, `Bearer ${signScreenToken(key, action)}`)).toBeTruthy();
    expect(await (await reply)?.json()).toEqual({ takeover: "done" });
    expect(await (await list(listClaim)).json()).toEqual({ items: [] });
    expect(screens.inUse(ownerKey, 1, "owner")).toBe(false);
    const cancelled = screens.operation(BOT, envelope, cancellation.signal);
    cancellation.abort();
    expect(await (await cancelled)?.json()).toEqual({ takeover: "expired" });
    expect(await (await list(listClaim)).json()).toEqual({ items: [] });
  } finally {
    cancellation.abort();
    vi.unstubAllGlobals();
  }
});

describe("ensure / stop (owner, generation)", () => {
  test.each(["snapshot", "destination"])("refuses to expose a computer after provider config %s verification fails", async (failure) => {
    const memory = memoryEngine();
    const release = inspectProviderRelease("opencode")!;
    const provider = providerVolumeNames(config.deployment, release);
    memory.volumes.set(provider.runtime, providerVolumeLabels(config.deployment, release.id, "runtime"));
    memory.volumes.set(provider.home, providerVolumeLabels(config.deployment, release.id, "home"));
    const verify = failure === "snapshot" ? "verifyReadOnlyVolumes" : "verifyReadOnlyMounts";
    vi.spyOn(memory.engine, verify).mockRejectedValueOnce(new Error("Bad config mount"));
    const computers = service(memory.engine);
    const request = { ...ensureOf(1, 1), profile: "agent" as const, agentProvider: release.id };
    await expect(computers.ensure(BOT, request)).rejects.toMatchObject({ code: "provider_config_invalid" });
    expect(await memory.engine.inspectContainer(resourceNames(config, BOT).container)).toBeNull();
    expect([...memory.volumes.keys()].some((name) => name.includes("-provider-config-"))).toBe(false);
    await expect(computers.ensure(BOT, { ...request, fence: 2 })).resolves.toMatchObject({ fresh: true });
  });

  test("native snapshots use the locked paths, no copy, and empty Codex home masks", () => {
    const snapshot = pinnedSnapshot();
    const claude = planSkillMounts(config, OWNER, BOT, "claude", snapshot)!;
    expect(claude.volumes[0]?.files).toEqual({
      ".claude-plugin/plugin.json": '{"name":"ownbot"}',
      "skills/release-notes/SKILL.md": snapshot.skills[0]?.content,
    });
    expect(claude.mounts).toEqual([{
      Type: "volume", Target: "/opt/ownbot/skills/claude", Source: claude.volumes[0]?.name,
      ReadOnly: true, VolumeOptions: { NoCopy: true },
    }]);
    const codex = planSkillMounts(config, OWNER, BOT, "codex", snapshot)!;
    expect(codex.volumes[0]?.files).toEqual({ "skills/release-notes/SKILL.md": snapshot.skills[0]?.content });
    expect(codex.volumes[1]?.files).toEqual({});
    expect(codex.mounts.map(({ Target, ReadOnly, VolumeOptions }) => [Target, ReadOnly, VolumeOptions.NoCopy])).toEqual([
      ["/workspace/.agents", true, true], ["/opt/ownbot/provider-home/.agents", true, true], ["/opt/ownbot/provider-home/skills", true, true],
    ]);
    const empty = { digest: skillsDigest([]), skills: [] };
    expect(planSkillMounts(config, OWNER, BOT, "claude", empty)).toBeUndefined();
    expect(planSkillMounts(config, OWNER, BOT, "codex", empty)?.mounts).toHaveLength(3);
    expect(() => planSkillMounts(config, OWNER, BOT, "claude", { ...snapshot, digest: empty.digest })).toThrow();
    expect(() => planSkillMounts(config, OWNER, BOT, "codex", { ...snapshot, skills: [{ ...snapshot.skills[0]!, content: "partial file" }] })).toThrow();
  });

  test("native snapshots mount supporting files as binary data and reject a changed file or nested SKILL.md", () => {
    const original = pinnedSnapshot().skills[0]!;
    const content = original.content.replace("description:", "license: MIT\nmetadata:\n  author: OwnBot\ndescription:");
    const files = { "reference/data.bin": "AP8=" };
    const skill = { ...original, content, files, contentDigest: skillContentDigest(content, files) };
    const snapshot = { digest: skillsDigest([skill]), skills: [skill] };
    const plugin = planSkillMounts(config, OWNER, BOT, "claude", snapshot);
    expect(plugin?.volumes[0]?.files["skills/release-notes/SKILL.md"]).toBe(content);
    expect(plugin?.volumes[0]?.files["skills/release-notes/reference/data.bin"]).toEqual(Buffer.from([0, 255]));
    expect(() => planSkillMounts(config, OWNER, BOT, "codex", { ...snapshot, skills: [{ ...skill, files: {} }] })).toThrow();
    const nested = { ...skill, files: { "reference/SKILL.md": "YQ==" } };
    nested.contentDigest = skillContentDigest(nested.content, nested.files);
    expect(() => planSkillMounts(config, OWNER, BOT, "codex", { digest: skillsDigest([nested]), skills: [nested] })).toThrow();
    const raw = { ...skill, content: content.replace("license:", "allowed-tools: Bash\nlicense:") };
    raw.contentDigest = skillContentDigest(raw.content, files);
    expect(() => planSkillMounts(config, OWNER, BOT, "claude", { digest: skillsDigest([raw]), skills: [raw] })).toThrow();
  });

  test("a changed pin replaces the computer and cleans unused volumes; a partial snapshot cannot boot", async () => {
    const memory = memoryEngine();
    const release = inspectProviderRelease("codex")!;
    const names = providerVolumeNames(config.deployment, release);
    memory.volumes.set(names.runtime, providerVolumeLabels(config.deployment, "codex", "runtime"));
    memory.volumes.set(names.home, providerVolumeLabels(config.deployment, "codex", "home"));
    const verify = vi.fn(memory.engine.verifyReadOnlyVolumes);
    memory.engine.verifyReadOnlyVolumes = verify;
    const computers = service(memory.engine);
    const first = pinnedSnapshot();
    const request = { ...ensureOf(1, 1), profile: "agent" as const, agentProvider: "codex", skills: first };
    const started = await computers.ensure(BOT, request);
    expect(verify.mock.calls[0]?.[0].volumes[0]).toMatchObject({ populate: true });
    const again = await computers.ensure(BOT, { ...request, fence: 2 });
    expect(again).toMatchObject({ fresh: false, specHash: started.specHash });
    expect(verify.mock.calls[2]?.[0].volumes[0]).toMatchObject({ populate: false });
    const oldName = [...memory.volumes.keys()].find((name) => name.endsWith(first.digest))!;
    const updated = await computers.ensure(BOT, { ...request, fence: 3, skills: pinnedSnapshot(OTHER_BOT) });
    expect(updated.fresh).toBe(true);
    expect(updated.specHash).not.toBe(started.specHash);
    expect(memory.volumes.has(oldName)).toBe(false);
    verify.mockRejectedValueOnce(new Error("Unexpected symlink or missing file"));
    await expect(computers.ensure(BOT, { ...request, fence: 4 })).rejects.toMatchObject({ code: "skills_snapshot_invalid" });
    expect(memory.containers.has(resourceNames(config, BOT).container)).toBe(false);
    expect([...memory.volumes.keys()].some((name) => name.includes("-skills-"))).toBe(false);
  });

  test("an agent computer of a provider mounts its locked volumes and reaches the provider's hosts", async () => {
    const memory = memoryEngine();
    const release = inspectProviderRelease("claude")!;
    const request = { ...ensureOf(1, 1), profile: "agent" as const, agentProvider: "claude", skills: { digest: skillsDigest([]), skills: [] } };
    await expect(service(memory.engine).ensure(BOT, request)).rejects.toMatchObject({ code: "provider_not_installed" });
    const noRelease = createComputerService({ ...DESKTOP_UP, config, engine: memory.engine, ready: async () => true, proxyReady: async () => true,
      resolveProviderRuntime: async () => undefined });
    await expect(noRelease.ensure(BOT, request)).rejects.toMatchObject({ code: "provider_not_installed" });
    const volumes = providerVolumeNames(config.deployment, release);
    memory.volumes.set(volumes.runtime, providerVolumeLabels(config.deployment, "claude", "runtime"));
    memory.volumes.set(volumes.home, providerVolumeLabels(config.deployment, "claude", "home"));
    await service(memory.engine).ensure(BOT, request);
    const policy = JSON.parse((memory.containers.get(resourceNames(config, BOT).proxy)!.spec.body.Env as string[])[0]!.slice("OWNBOT_EGRESS_POLICY=".length)) as { hosts: string[] };
    expect(policy.hosts).toEqual([...new Set([...EGRESS.hosts, ...release.hosts])].sort());
  });
  test("ensure creates workspace, internal network and computer, then reuses it; the response carries the endpoint and token", async () => {
    const memory = memoryEngine();
    const computers = service(memory.engine);
    const first = await computers.ensure(BOT, ensureOf(1, 1));
    expect(EnsureResponseSchema.parse(first)).toMatchObject({ generation: 1, fresh: true, endpoint: { host: "172.30.0.2", port: 4100 } });
    expect(memory.networks.get(resourceNames(config, BOT).network)?.internal).toBe(true);
    expect(memory.containers.get(resourceNames(config, BOT).container)?.stdin).toBe(`${first.token}\n`);
    const again = await computers.ensure(BOT, ensureOf(1, 2));
    expect(again.fresh).toBe(false);
    expect(again.token).toBe(first.token);
    expect(memory.calls.filter((call) => call === `createContainer ${resourceNames(config, BOT).container}`)).toHaveLength(1);
  });

  test("another owner's resources under the bot's names are a conflict: never adopted, no token", async () => {
    const memory = memoryEngine();
    await service(memory.engine).ensure(BOT, ensureOf(1, 1));
    await expect(service(memory.engine).ensure(BOT, ensureOf(2, 1, STRANGER))).rejects.toMatchObject({ code: "conflict" });
    await expect(service(memory.engine).stop(BOT, { ownerKey: STRANGER, generation: 1, fence: 1 })).rejects.toMatchObject({ code: "conflict" });
    // The owner's computer and proxy are untouched.
    expect(memory.containers.size).toBe(2);
  });

  test("a newer generation replaces the old computer; an old worker can neither ensure nor stop the new one", async () => {
    const memory = memoryEngine();
    const computers = service(memory.engine);
    await computers.ensure(BOT, ensureOf(1, 1));
    const second = await computers.ensure(BOT, ensureOf(2, 2));
    expect(second).toMatchObject({ generation: 2, fresh: true });
    expect(memory.calls).toContain(`removeContainer ${resourceNames(config, BOT).container}`);
    await expect(computers.ensure(BOT, ensureOf(1, 3))).rejects.toMatchObject({ code: "conflict" });
    await expect(computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 3 })).rejects.toMatchObject({ code: "conflict" });
    expect([...memory.containers.values()][0]!.spec.body.Labels[LABEL.generation]).toBe("2");
  });

  test("stop removes the computer and its network and keeps the workspace; stopping again is not found", async () => {
    const memory = memoryEngine();
    const computers = service(memory.engine);
    await computers.ensure(BOT, ensureOf(1, 1));
    await computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 1 });
    expect(memory.containers.size).toBe(0);
    expect(memory.networks.size).toBe(0);
    expect(memory.volumes.has(resourceNames(config, BOT).volume)).toBe(true);
    await expect(computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 1 })).rejects.toMatchObject({ code: "not_found" });
  });

  test("Docker down, the image missing, or a computer never ready: unavailable, and nothing is left running", async () => {
    await expect(service(memoryEngine({ down: true }).engine).ensure(BOT, ensureOf(1, 1))).rejects.toMatchObject({ code: "unavailable" });
    const noImage = memoryEngine({ images: [] });
    await expect(service(noImage.engine).ensure(BOT, ensureOf(1, 1))).rejects.toMatchObject({ code: "unavailable" });
    expect(noImage.calls).toEqual([]);
    const neverReady = memoryEngine();
    await expect(service(neverReady.engine, async () => false).ensure(BOT, ensureOf(1, 1))).rejects.toMatchObject({ code: "unavailable" });
    expect(neverReady.containers.size).toBe(0);
  });

  test("a refused ensure is logged with its code and bot, never the token or owner key", async () => {
    const log = vi.fn();
    const app = createSupervisorApp({ token: TOKEN, computers: service(memoryEngine({ images: [] }).engine), healthy: async () => true, log });
    const response = await app.request(`/computers/${BOT}/ensure`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(ensureOf(1, 1)),
    });
    expect(response.status).not.toBe(200);
    expect(log).toHaveBeenCalledExactlyOnceWith({ event: "supervisor.request_failed", action: "ensure", botId: BOT, code: "unavailable", errorName: "SupervisorError" });
    expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify(log.mock.calls)).not.toContain(OWNER);
  });

  test("the default request logger redacts errors before writing the structured event", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const computer = service(memoryEngine().engine);
    const failure = Object.assign(new Error("Computer startup failed"), { name: "https://provider.example.test/?code=private-code" });
    vi.spyOn(computer, "ensure").mockRejectedValue(failure);
    const app = createSupervisorApp({ token: TOKEN, computers: computer, healthy: async () => true });
    try {
      await app.request(`/computers/${BOT}/ensure`, {
        method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(ensureOf(1, 1)),
      });
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.parse(warn.mock.calls[0]![0])).toMatchObject({
        event: "supervisor.request_failed", level: "warn", action: "ensure", botId: BOT, errorName: "[Redacted]",
      });
    } finally {
      warn.mockRestore();
    }
  });

  test("the inventory lists only this deployment's computers, without tokens", async () => {
    const memory = memoryEngine();
    const computers = service(memory.engine);
    await computers.ensure(BOT, ensureOf(4, 1));
    const listed = await computers.list();
    expect(listed).toEqual([{ providerRef: resourceNames(config, BOT).container, botId: BOT, ownerHash: OWNER, generation: 4, state: "running", specHash: computerSpec(config, { ...specTarget, generation: 4 }).specHash }]);
    expect(JSON.stringify(listed)).not.toContain(computerToken(config, OWNER, BOT, 4));
  });
});

describe("Team Computer", () => {
  const teamKey = "e".repeat(64);
  const request = { ...ensureOf(1, 1), teamKey, teamShared: true as const };
  const peer = { ...ensureOf(1, 1, STRANGER), teamKey, teamShared: true as const };
  const nextBot = "33333333-3333-4333-8333-333333333333";

  test.each(PROVIDER_RELEASES.filter(({ teamKeyOnly }) => teamKeyOnly))("mounts only the projected $id login and isolates both actors' state", async (release) => {
    const { engine, containers, volumes } = memoryEngine({ firewall: true });
    const provider = providerVolumeNames(config.deployment, release);
    volumes.set(provider.home, providerVolumeLabels(config.deployment, release.id, "home"));
    volumes.set(provider.runtime, providerVolumeLabels(config.deployment, release.id, "runtime"));
    const prepareTeamLogin = vi.fn(async () => true);
    const verify = vi.spyOn(engine, "verifyReadOnlyMounts");
    const computers = createComputerService({ ...DESKTOP_UP, config, engine, prepareTeamLogin, ready: async () => true, proxyReady: async () => true });
    const cli = { ...request, profile: "agent" as const, agentProvider: release.id, skills: emptySkillSnapshot(release.id) };
    const first = await computers.ensure(BOT, cli);
    // A member's Team-key agent never gets the key mounted. Without the model gateway it is refused.
    await expect(computers.ensure(BOT, { ...cli, ownerKey: STRANGER, sharedWorkspace: true })).rejects.toMatchObject({ code: "provider_private_only" });
    const second = await computers.ensure(BOT, { ...cli, ownerKey: STRANGER, sharedWorkspace: true, modelGateway: true });
    const owner = (containers.get(first.providerRef)!.spec as ComputerSpec).body;
    const member = (containers.get(second.providerRef)!.spec as ComputerSpec).body;
    const login = { Type: "volume", Source: provider.home, Target: "/opt/ownbot/team-login", ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: TEAM_LOGIN_SUBPATH } };
    expect(owner.HostConfig.Mounts.filter(({ Source }) => Source === provider.home)).toEqual([login]);
    expect(owner.Env).toContain("OWNBOT_AGENT_TEAM_KEY=1");
    expect(member.HostConfig.Mounts.some(({ Source }) => Source === provider.home)).toBe(false);
    expect(member.Env).not.toContain("OWNBOT_AGENT_TEAM_KEY=1");
    expect(member.Env).toContain("OWNBOT_AGENT_MODEL_GATEWAY=1");
    for (const spec of [owner, member]) {
      expect(spec.Env.some((entry) => entry.startsWith("OWNBOT_AGENT_SIGNED_IN_FILE="))).toBe(false);
      expect(spec.HostConfig).toMatchObject({ Memory: 2 * 1024 ** 3, NanoCpus: 2_000_000_000, PidsLimit: 2048, ShmSize: 256 * 1024 ** 2, IpcMode: "private" });
    }
    expect(prepareTeamLogin).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(verify.mock.calls.filter(([ref]) => ref === second.providerRef))).not.toContain(TEAM_LOGIN_SUBPATH);
    const shared = { Type: "volume", Source: `ownbot-${config.deployment}-team-${teamKey}`, Target: "/team/shared", ReadOnly: false };
    expect(owner.HostConfig.Mounts).toContainEqual(shared);
    expect(member.HostConfig.Mounts).toContainEqual(shared);
    const ownerPrivate = new Set(owner.HostConfig.Mounts.filter(({ ReadOnly, Target }) => !ReadOnly && Target !== shared.Target).map(({ Source }) => Source));
    const memberPrivate = new Set(member.HostConfig.Mounts.filter(({ ReadOnly, Target }) => !ReadOnly && Target !== shared.Target).map(({ Source }) => Source));
    expect(ownerPrivate.size).toBe(3);
    expect(memberPrivate.size).toBe(3);
    expect(member.HostConfig.Mounts.some(({ Source }) => ownerPrivate.has(Source))).toBe(false);
    expect(owner.HostConfig.Mounts.some(({ Source }) => memberPrivate.has(Source))).toBe(false);
    expect(computerSpec(config, { ...specTarget, profile: "agent", release }).body.HostConfig.Mounts)
      .toContainEqual({ Type: "volume", Source: provider.home, Target: PROVIDER_HOME, ReadOnly: false });
    await expect(computers.ensure(nextBot, peer)).rejects.toMatchObject({ code: "busy" });
  });

  test("a generation without Team authorization loses the shared mount and keeps only its own private volumes", async () => {
    const { engine, containers } = memoryEngine();
    const computers = service(engine);
    const owner = await computers.ensure(BOT, request);
    const ownerRuntime = containers.get(owner.providerRef);
    await expect(computers.ensure(BOT, { ...peer, sharedWorkspace: true, teamShared: undefined })).rejects.toMatchObject({ code: "provider_private_only" });
    const member = await computers.ensure(BOT, { ...peer, sharedWorkspace: true, fence: 2 });
    const memberRuntime = containers.get(member.providerRef)!;
    expect((memberRuntime.spec as ComputerSpec).body.HostConfig.Mounts).toContainEqual(expect.objectContaining({ Target: "/team/shared", ReadOnly: false }));
    await computers.stop(BOT, { ownerKey: peer.ownerKey, generation: 1, fence: 3, revoke: true });
    await expect(computers.ensure(BOT, { ...peer, sharedWorkspace: true, fence: 4 })).rejects.toMatchObject({ code: "conflict" });
    expect(containers.has(member.providerRef)).toBe(false);

    const next = await computers.ensure(BOT, { ...ensureOf(2, 4, peer.ownerKey), sharedWorkspace: true });
    const names = resourceNames(config, BOT, peer.ownerKey);
    expect((containers.get(next.providerRef)!.spec as ComputerSpec).body.HostConfig.Mounts).toEqual([
      { Type: "volume", Source: names.volume, Target: "/workspace", ReadOnly: false },
      { Type: "volume", Source: names.browserProfile, Target: "/var/lib/ownbot-desktop", ReadOnly: false },
    ]);
    expect(containers.get(owner.providerRef)).toBe(ownerRuntime);
  });

  test("closes only the crashed runtime and fences delayed cleanup after a new boot", async () => {
    const { engine, containers, calls } = memoryEngine();
    const computers = service(engine);
    const a = await computers.ensure(BOT, request);
    const b = await computers.ensure(BOT, { ...peer, sharedWorkspace: true });
    const peerRuntime = containers.get(b.providerRef);
    containers.get(a.providerRef)!.running = false;
    await computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 2, ifExited: true });
    expect(containers.get(b.providerRef)).toBe(peerRuntime);
    expect(containers.has(resourceNames(config, BOT).proxy)).toBe(false);
    const recovered = await computers.ensure(BOT, { ...request, generation: 2, fence: 3 });
    const before = calls.length;
    await expect(computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 2, ifExited: true })).rejects.toMatchObject({ code: "conflict" });
    await expect(computers.stop(BOT, { ownerKey: OWNER, generation: 2, fence: 4, ifExited: true })).rejects.toMatchObject({ code: "busy" });
    await expect(computers.stop(BOT, { ownerKey: OWNER, generation: 2, fence: 3 })).rejects.toMatchObject({ code: "conflict" });
    expect(calls.slice(before)).toEqual([]);
    expect(containers.get(recovered.providerRef)?.running).toBe(true);
  });

  test("isolates screen control by actor and invalidates the old boot within a generation", async () => {
    const { engine, containers } = memoryEngine();
    const computers = service(engine);
    const key = "screen-key".repeat(4);
    const now = 1_800_000_000_000;
    const screens = createSupervisorScreens(config, engine, key, () => now, undefined, DESKTOP_READY);
    const memberId = nextBot;
    const memberKey = createHash("sha256").update(`ownbot.owner.v1|test|${memberId}|${BOT}`).digest("hex");
    const owner = await computers.ensure(BOT, request);
    const memberRequest = { ...peer, ownerKey: memberKey, sharedWorkspace: true as const };
    const member = await computers.ensure(BOT, memberRequest);
    const scope = { botId: BOT, generation: 1, sessionId: nextBot, expiresAt: now + 20_000 };
    const ownerScope = { ...scope, userId: OTHER_BOT, ownerKey: OWNER };
    const memberScope = { ...scope, userId: memberId, ownerKey: memberKey };
    const ownerClaim = { ...ownerScope, instance: containers.get(owner.providerRef)!.instance, purpose: "session", action: "control" } as const;
    const memberClaim = { ...memberScope, instance: containers.get(member.providerRef)!.instance, purpose: "session", action: "control" } as const;
    const mode = (claim: ScreenClaims) => screens.mode(BOT, `Bearer ${signScreenToken(key, claim)}`);
    expect(await mode(ownerClaim)).toEqual({ instance: ownerClaim.instance });
    expect(await mode(memberClaim)).toEqual({ instance: memberClaim.instance });
    expect(memberClaim.instance).not.toBe(ownerClaim.instance);
    expect(await mode({ ...memberClaim, ownerKey: OWNER })).toBeNull();
    expect(await mode({ ...memberScope, purpose: "renew", instance: ownerClaim.instance })).toBeNull();
    containers.get(member.providerRef)!.running = false;
    const next = await computers.ensure(BOT, { ...memberRequest, fence: 2 });
    expect(next.token).not.toBe(member.token);
    expect(await mode(memberClaim)).toBeNull();
    expect(await mode({ ...memberScope, purpose: "renew", instance: memberClaim.instance })).toBeNull();
    expect(await mode({ ...ownerScope, purpose: "renew", instance: ownerClaim.instance })).toBeTruthy();
  });

  test("partners share a machine and shared volume with distinct workspaces, desktop profiles and egress", async () => {
    const memory = memoryEngine({ firewall: true });
    const computers = service(memory.engine);
    const requests = [request, { ...peer, egress: { revision: 3, mode: "open" as const, hosts: [] } }];
    const a = await computers.ensure(BOT, requests[0]!);
    const b = await computers.ensure(OTHER_BOT, requests[1]!);
    expect(await computers.listTeams()).toEqual([{ key: teamKey, state: "running", runningBots: 2 }]);
    expect((await computers.list()).map((entry) => entry.teamKey)).toEqual([teamKey, teamKey]);
    expect(a.token).not.toBe(b.token);
    const namesA = resourceNames(config, BOT);
    const namesB = resourceNames(config, OTHER_BOT);
    const specA = memory.containers.get(a.providerRef)!.spec as ComputerSpec;
    const specB = memory.containers.get(b.providerRef)!.spec as ComputerSpec;
    const shared = specA.body.HostConfig.Mounts.find((mount) => mount.Target === "/team/shared")!;
    expect(specB.body.HostConfig.Mounts).toContainEqual(shared);
    expect(specA.body.HostConfig.Mounts).toHaveLength(4);
    expect(specB.body.HostConfig.Mounts).toHaveLength(4);
    expect(specA.body.HostConfig.Mounts).toContainEqual(expect.objectContaining({ Target: `/team/bots/${BOT}`, Source: namesA.volume }));
    expect(specB.body.HostConfig.Mounts).toContainEqual(expect.objectContaining({ Target: `/team/bots/${OTHER_BOT}`, Source: namesB.volume }));
    expect(specA.body.HostConfig.Mounts.map((mount) => mount.Source)).not.toContain(namesB.volume);
    expect(specA.body.HostConfig.Mounts.map((mount) => mount.Source)).not.toContain(namesB.browserProfile);
    expect(specB.body.HostConfig.Mounts.map((mount) => mount.Source)).not.toContain(namesA.volume);
    expect(specA.body.HostConfig.NetworkMode).toBe(namesA.network);
    expect(specB.body.HostConfig.NetworkMode).toBe(namesB.network);
    expect(memory.networks.get(namesA.network)?.internal).toBe(true);
    expect(memory.networks.get(namesB.network)?.internal).toBe(false);
    expect(memory.calls.filter((call) => call.startsWith("verifyWebAccessFirewall"))).toEqual([
      `verifyWebAccessFirewall ${namesB.network} ${namesB.routedBridge}`,
    ]);
    expect(memory.containers.get(namesA.proxy)?.spec.body.Labels[LABEL.egress]).toBe(egressPolicyHash(request.egress));
    expect(memory.containers.get(namesB.proxy)?.spec.body.Labels[LABEL.egress]).toBe(egressPolicyHash(requests[1]!.egress));

    // Revoke the open bot without touching the allowlisted bot or its proxy.
    const proxyA = memory.containers.get(namesA.proxy);
    await computers.stop(OTHER_BOT, { ownerKey: peer.ownerKey, generation: 1, fence: 2, revoke: true });
    expect(memory.containers.get(namesA.proxy)).toBe(proxyA);
    expect(memory.containers.has(namesB.proxy)).toBe(false);
    expect(await computers.listTeams()).toEqual([{ key: teamKey, state: "running", runningBots: 1 }]);
  });

  test("a crash and failed replacement leave the other bot alive and the machine sleeps after its last stop", async () => {
    const { engine, containers } = memoryEngine();
    const ready = vi.fn(async () => true);
    const computers = service(engine, ready);
    const a = await computers.ensure(BOT, request);
    const b = await computers.ensure(OTHER_BOT, peer);
    const healthy = containers.get(b.providerRef);
    containers.get(a.providerRef)!.running = false;
    ready.mockResolvedValueOnce(false);
    await expect(computers.ensure(BOT, { ...request, generation: 2, fence: 2 })).rejects.toMatchObject({ code: "unavailable" });
    expect(containers.get(b.providerRef)).toBe(healthy);
    expect(await computers.listTeams()).toEqual([{ key: teamKey, state: "running", runningBots: 1 }]);
    await computers.stop(OTHER_BOT, { ownerKey: peer.ownerKey, generation: 1, fence: 2 });
    expect(await computers.listTeams()).toEqual([{ key: teamKey, state: "stopped", runningBots: 0 }]);
    await service(engine).ensure(BOT, { ...request, generation: 3, fence: 3 });
    expect(await computers.listTeams()).toEqual([{ key: teamKey, state: "running", runningBots: 1 }]);
  });

  test("concurrent boots reserve independent places on a bounded Team Computer", async () => {
    const { engine } = memoryEngine();
    let bothArrived!: () => void;
    let finishBoots!: () => void;
    const entered = new Promise<void>((resolve) => { bothArrived = resolve; });
    const proceed = new Promise<void>((resolve) => { finishBoots = resolve; });
    let arriving = 0;
    const computers = createComputerService({ ...DESKTOP_UP, config, engine, ready: async () => true, async proxyReady() {
      if (++arriving === 2) bothArrived();
      await proceed;
      return true;
    } });
    const boots = Promise.all([computers.ensure(BOT, request), computers.ensure(OTHER_BOT, peer)]);
    try {
      await entered;
      expect(await computers.listTeams()).toEqual([{ key: teamKey, state: "starting", runningBots: 0 }]);
      await expect(computers.ensure(nextBot, request)).rejects.toMatchObject({ code: "busy" });
    } finally {
      finishBoots();
      await boots;
    }
  });

  test("migration and rollback reuse the original bot volumes across generations", async () => {
    const { engine, volumes, containers } = memoryEngine();
    const computers = service(engine);
    const original = await computers.ensure(BOT, ensureOf(1, 1));
    const names = resourceNames(config, BOT);
    const originalWorkspace = volumes.get(names.volume);
    const originalProfile = volumes.get(names.browserProfile);
    await expect(computers.ensure(BOT, request)).rejects.toMatchObject({ code: "conflict" });
    await computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 2 });
    const migrated = await computers.ensure(BOT, { ...request, generation: 2, fence: 3 });
    expect(migrated.providerRef).toBe(original.providerRef);
    expect(migrated.token).not.toBe(original.token);
    expect(volumes.get(names.volume)).toBe(originalWorkspace);
    expect(volumes.get(names.browserProfile)).toBe(originalProfile);
    await computers.stop(BOT, { ownerKey: OWNER, generation: 2, fence: 4 });
    await computers.ensure(BOT, ensureOf(3, 5));
    expect(volumes.get(names.volume)).toBe(originalWorkspace);
    expect(volumes.get(names.browserProfile)).toBe(originalProfile);
    expect((containers.get(original.providerRef)!.spec as ComputerSpec).body.HostConfig.Mounts).toHaveLength(2);
    expect(await computers.listTeams()).toEqual([{ key: teamKey, state: "stopped", runningBots: 0 }]);
  });

  test("team inventory is authenticated and a tool runtime cannot opt into a provider home", async () => {
    const app = createSupervisorApp({ token: TOKEN, computers: service(memoryEngine().engine), healthy: async () => true });
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    const ensure = (body: unknown) => app.request(`/computers/${BOT}/ensure`, { method: "POST", headers, body: JSON.stringify(body) });
    expect((await app.request("/computers/teams")).status).toBe(401);
    const refused = await ensure({ ...request, profile: "agent", agentProvider: "cursor" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "provider_private_only" });
    expect((await ensure(request)).status).toBe(200);
    expect(await (await app.request("/computers/teams", { headers })).json()).toEqual({ teams: [{ key: teamKey, state: "running", runningBots: 1 }] });
  });
});

describe("supervisor HTTP", () => {
  const app = () => createSupervisorApp({ token: TOKEN, computers: service(memoryEngine().engine), healthy: async () => true });
  const post = (path: string, body: unknown, token = TOKEN) =>
    app().request(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });

  test("health is open and says only ready; every verb needs the bearer token", async () => {
    expect(await (await app().request("/health")).json()).toEqual({ ready: true });
    expect((await post(`/computers/${BOT}/ensure`, { ownerKey: OWNER, generation: 1, fence: 1 }, "x".repeat(40))).status).toBe(401);
    expect((await app().request("/computers")).status).toBe(401);
    expect((await post(`/computers/${BOT}/ensure`, ensureOf(1, 1))).status).toBe(200);
  });

  test("strict envelopes only: Docker options, images, mounts or env are refused; ids are UUIDs; bodies are bounded", async () => {
    expect((await post(`/computers/${BOT}/ensure`, { ...ensureOf(1, 1), image: "evil" })).status).toBe(400);
    expect((await post(`/computers/${BOT}/ensure`, { ...ensureOf(1, 1), HostConfig: { Privileged: true } })).status).toBe(400);
    expect((await post("/computers/not-a-uuid/ensure", { ownerKey: OWNER, generation: 1, fence: 1 })).status).toBe(404);
    expect((await post(`/computers/${BOT}/ensure`, { ...ensureOf(1, 1), pad: "x".repeat(60_000) })).status).toBe(400);
    expect((await post(`/computers/${BOT}/exec`, { command: "id" })).status).toBe(404);
  });

  test("an ensure without a policy, or with a policy that is not exact hosts, is refused", async () => {
    expect((await post(`/computers/${BOT}/ensure`, { ownerKey: OWNER, generation: 1, fence: 1 })).status).toBe(400);
    for (const hosts of [["*.example.com"], ["10.0.0.1"], ["a.example.com\nallow all"], Array.from({ length: 129 }, (_, i) => `h${i}.example.com`)]) {
      expect((await post(`/computers/${BOT}/ensure`, { ...ensureOf(1, 1), egress: { revision: 1, hosts } })).status, hosts[0]).toBe(400);
    }
    expect((await post(`/computers/${BOT}/ensure`, { ...ensureOf(1, 1), egress: { ...EGRESS, config: "x" } })).status).toBe(400);
    // 128 hosts of the longest size fit the body limit.
    const longest = Array.from({ length: 128 }, (_, i) => `${String(i).padStart(3, "0")}${"a".repeat(57)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`);
    expect((await post(`/computers/${BOT}/ensure`, { ...ensureOf(1, 1), egress: { revision: 1, hosts: longest } })).status).toBe(200);
  });
});

describe("egress proxy and networks", () => {
  test("the proxy spec: 65534, no capability, read-only, small limits, alias on the internal network, policy as typed JSON only", () => {
    const spec = proxySpec(config, OWNER, BOT, 3, EGRESS);
    const host = spec.body.HostConfig as Record<string, unknown>;
    expect(spec.name).toBe(resourceNames(config, BOT).proxy);
    expect(spec.body).toMatchObject({ Image: config.proxyImage, User: PROXY_UID, Env: [`OWNBOT_EGRESS_POLICY={"revision":2,"hosts":["api.example.com"]}`] });
    expect(host).toMatchObject({
      CapDrop: ["ALL"], CapAdd: [], SecurityOpt: ["no-new-privileges:true"], Privileged: false, ReadonlyRootfs: true,
      Memory: 64 * 1024 * 1024, PidsLimit: 64, NetworkMode: resourceNames(config, BOT).network, Dns: ["192.0.2.53"],
      Sysctls: { "net.ipv4.ip_forward": "0" }, PortBindings: {}, PublishAllPorts: false, Devices: [],
    });
    expect(host).not.toHaveProperty("Mounts");
    expect(spec.body.NetworkingConfig).toEqual({ EndpointsConfig: { [resourceNames(config, BOT).network]: { Aliases: ["egress-proxy"] } } });
    expect(spec.body.Labels).toMatchObject({ [LABEL.owner]: OWNER, [LABEL.kind]: "proxy", [LABEL.generation]: "3", [LABEL.egressRevision]: "2", [LABEL.egress]: egressPolicyHash(EGRESS) });
    expect(JSON.stringify(spec)).not.toContain(config.masterKey);
    expect(proxySpec({ ...config, egressDns: [] }, OWNER, BOT, 3, EGRESS).body.HostConfig).not.toHaveProperty("Dns");
  });

  test("a runsc computer resolves its proxy from a hosts entry, drops Docker's seccomp profile and hashes its runtime", () => {
    const runsc = { ...config, runtime: "runsc" } as const;
    const spec = computerSpec(runsc, { ...specTarget, proxyAddress: "172.30.0.2" });
    expect(spec.body.HostConfig.ExtraHosts).toEqual([`${SANDBOX_EGRESS_PROXY_HOST}:172.30.0.2`]);
    expect(spec.body.HostConfig.SecurityOpt).toEqual(["no-new-privileges:true", "seccomp=unconfined"]);
    expect(spec.specHash).toMatchInlineSnapshot(`"7992e0834863b91dc0f38787bcd2156583e6397a9349db1333f8c841e9146255"`);
    const runc = computerSpec(config, { ...specTarget, proxyAddress: "172.30.0.2" });
    expect(runc.body.HostConfig).not.toHaveProperty("ExtraHosts");
    expect(runc.body.HostConfig.SecurityOpt).toEqual(["no-new-privileges:true"]);
    expect(() => computerSpec(runsc, specTarget)).toThrow("A runsc computer needs its proxy address");
  });

  test("a runsc deployment gives a bot's proxy one fixed MAC so a replaced proxy stays reachable from gVisor", () => {
    const runsc = { ...config, runtime: "runsc" } as const;
    const endpoint = (spec: ContainerSpec) => (spec.body.NetworkingConfig as { EndpointsConfig: Record<string, { MacAddress?: string }> })
      .EndpointsConfig[resourceNames(config, BOT).network];
    const mac = endpoint(proxySpec(runsc, OWNER, BOT, 3, EGRESS))?.MacAddress;
    // gVisor keeps the old neighbor entry for about 30 seconds; the recreated proxy keeps its address and MAC.
    expect(mac).toMatch(/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/);
    expect(Number.parseInt(mac!.slice(0, 2), 16) & 0b11).toBe(0b10);
    expect(endpoint(proxySpec(runsc, OWNER, BOT, 4, { revision: 3, hosts: [] }))?.MacAddress).toBe(mac);
    expect(endpoint(proxySpec(runsc, OWNER, OTHER_BOT, 3, EGRESS))?.MacAddress).not.toBe(mac);
    expect(endpoint(proxySpec(config, OWNER, BOT, 3, EGRESS))).not.toHaveProperty("MacAddress");
  });

  test("bridge names are fixed per bot for the host firewall and fit Linux's 15 characters", () => {
    const names = resourceNames(config, BOT);
    expect(names.internalBridge).toMatch(/^ownbot-ci[A-Za-z0-9_-]{6}$/);
    expect(names.routedBridge).toMatch(/^ownbot-cr[A-Za-z0-9_-]{6}$/);
    expect(names.outboundBridge).toMatch(/^obo[0-9a-f]{12}$/);
    expect(resourceNames(config, OTHER_BOT).internalBridge).not.toBe(names.internalBridge);
  });

  test("ensure starts the proxy before the computer, on the internal network and the bot's own outbound network", async () => {
    const memory = memoryEngine();
    await service(memory.engine).ensure(BOT, ensureOf(1, 1));
    const names = resourceNames(config, BOT);
    expect(memory.networks.get(names.network)).toMatchObject({ internal: true, bridgeName: names.internalBridge });
    expect(memory.networks.get(names.outbound)).toMatchObject({ internal: false, bridgeName: names.outboundBridge, labels: { [LABEL.kind]: "outbound", [LABEL.owner]: OWNER } });
    expect(memory.calls.indexOf(`startContainer ${names.proxy}`)).toBeLessThan(memory.calls.indexOf(`createContainer ${names.container}`));
    expect(memory.containers.get(names.proxy)!.networks).toEqual([names.network, names.outbound]);
    // The computer is on its internal network only: no route out but its proxy.
    expect(memory.containers.get(names.container)!.networks).toEqual([names.network]);
  });

  test("the same policy keeps the proxy; a new revision or host list replaces it (revocation) and keeps the computer", async () => {
    const memory = memoryEngine();
    const computers = service(memory.engine);
    const names = resourceNames(config, BOT);
    await computers.ensure(BOT, ensureOf(1, 1));
    await computers.ensure(BOT, ensureOf(1, 2));
    expect(memory.calls.filter((call) => call === `createContainer ${names.proxy}`)).toHaveLength(1);
    const revised = await computers.ensure(BOT, ensureOf(1, 3, OWNER, { revision: 3, hosts: [] }));
    expect(revised.fresh).toBe(false);
    expect(memory.calls.filter((call) => call === `removeContainer ${names.proxy}`)).toHaveLength(1);
    expect(memory.containers.get(names.proxy)!.spec.body.Labels[LABEL.egressRevision]).toBe("3");
    expect(memory.calls.filter((call) => call === `createContainer ${names.container}`)).toHaveLength(1);
  });

  test("a proxy that cannot start or never listens fails closed: unavailable, no proxy left, no computer started", async () => {
    const names = resourceNames(config, BOT);
    const exits = memoryEngine({ proxyStarts: false });
    await expect(service(exits.engine).ensure(BOT, ensureOf(1, 1))).rejects.toMatchObject({ code: "unavailable" });
    expect(exits.containers.has(names.proxy)).toBe(false);
    expect(exits.containers.has(names.container)).toBe(false);
    const silent = memoryEngine();
    await expect(createComputerService({ ...DESKTOP_UP, config, engine: silent.engine, ready: async () => true, proxyReady: async () => false }).ensure(BOT, ensureOf(1, 1))).rejects.toMatchObject({ code: "unavailable" });
    expect(silent.containers.size).toBe(0);
    const noProxyImage = memoryEngine({ images: [config.image] });
    await expect(service(noProxyImage.engine).ensure(BOT, ensureOf(1, 1))).rejects.toMatchObject({ code: "unavailable" });
    expect(noProxyImage.calls).toEqual([]);
  });

  test("a missing proxy is started again by the next ensure; another owner's proxy is a conflict", async () => {
    const memory = memoryEngine();
    const computers = service(memory.engine);
    const names = resourceNames(config, BOT);
    await computers.ensure(BOT, ensureOf(1, 1));
    memory.containers.delete(names.proxy);
    await computers.ensure(BOT, ensureOf(1, 2));
    expect(memory.containers.get(names.proxy)?.running).toBe(true);
    memory.containers.get(names.proxy)!.spec.body.Labels[LABEL.owner] = STRANGER;
    await expect(computers.ensure(BOT, ensureOf(1, 3))).rejects.toMatchObject({ code: "conflict" });
  });

  test("a network left by an older spec (no bridge name) is replaced with what is attached to it", async () => {
    const memory = memoryEngine();
    const names = resourceNames(config, BOT);
    await service(memory.engine).ensure(BOT, ensureOf(1, 1));
    memory.networks.get(names.network)!.bridgeName = null;
    const again = await service(memory.engine).ensure(BOT, ensureOf(1, 2));
    expect(again.fresh).toBe(true);
    expect(memory.calls).toContain(`removeNetwork ${names.network}`);
    expect(memory.networks.get(names.network)?.bridgeName).toBe(names.internalBridge);
  });

  test("stop removes computer, proxy and both networks; a newer generation's proxy is not an old worker's to stop", async () => {
    const memory = memoryEngine();
    const computers = service(memory.engine);
    await computers.ensure(BOT, ensureOf(2, 1));
    await expect(computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 2 })).rejects.toMatchObject({ code: "conflict" });
    await computers.stop(BOT, { ownerKey: OWNER, generation: 2, fence: 3 });
    expect(memory.containers.size).toBe(0);
    expect(memory.networks.size).toBe(0);
  });
});

describe("supervisor settings", () => {
  const base = {
    SUPERVISOR_TOKEN: TOKEN,
    SUPERVISOR_MASTER_KEY: "k".repeat(40),
    SUPERVISOR_IMAGE: `ownbot-agent-computer@sha256:${"e".repeat(64)}`,
    SUPERVISOR_PROXY_IMAGE: `sha256:${"9".repeat(64)}`,
  };
  test("defaults to runc and accepts either supported runtime explicitly", () => {
    expect(readSupervisorSettings(base).runtime).toBe("runc");
    expect(readSupervisorSettings({ ...base, SUPERVISOR_RUNTIME: "runc" }).runtime).toBe("runc");
    expect(readSupervisorSettings({ ...base, SUPERVISOR_RUNTIME: "runsc" }).runtime).toBe("runsc");
  });

  test.each(["", "kata", "RUNSC"])("rejects unsupported runtime %j", (runtime) => {
    expect(() => readSupervisorSettings({ ...base, SUPERVISOR_RUNTIME: runtime })).toThrow(/SUPERVISOR_RUNTIME/);
  });

  test("passes the configured shell isolation policy into the computer and hashes changes", () => {
    const defaults = readSupervisorSettings(base);
    const bestEffort = readSupervisorSettings({ ...base, SANDBOX_SHELL_ISOLATION: "best-effort" });
    const required = readSupervisorSettings({ ...base, SANDBOX_SHELL_ISOLATION: "required" });
    expect(defaults.shellIsolation).toBe("best-effort");
    expect(computerSpec(defaults, specTarget).specHash).toBe(computerSpec(bestEffort, specTarget).specHash);
    const spec = computerSpec(required, specTarget);
    expect(spec.body.Env).toContain("SANDBOX_SHELL_ISOLATION=required");
    expect(spec.specHash).not.toBe(computerSpec(defaults, specTarget).specHash);
  });

  test.each(["", "off", "REQUIRED"])("rejects unsupported shell isolation policy %j", (policy) => {
    expect(() => readSupervisorSettings({ ...base, SANDBOX_SHELL_ISOLATION: policy })).toThrow(/SANDBOX_SHELL_ISOLATION/);
  });

  test("a proxy image not pinned, or a resolver that is not IPv4, refuses to start", () => {
    expect(readSupervisorSettings({ ...base, SUPERVISOR_EGRESS_DNS: "192.0.2.53, 198.51.100.53" })).toMatchObject({ proxyImage: base.SUPERVISOR_PROXY_IMAGE, egressDns: ["192.0.2.53", "198.51.100.53"] });
    expect(readSupervisorSettings(base).egressDns).toEqual([]);
    expect(() => readSupervisorSettings({ ...base, SUPERVISOR_PROXY_IMAGE: "" })).toThrow(/PROXY_IMAGE/);
    expect(() => readSupervisorSettings({ ...base, SUPERVISOR_PROXY_IMAGE: "ownbot-egress-proxy:6.1b" })).toThrow(/pinned/);
    expect(() => readSupervisorSettings({ ...base, SUPERVISOR_EGRESS_DNS: "dns.example.com" })).toThrow(/EGRESS_DNS/);
    expect(() => readSupervisorSettings({ ...base, SUPERVISOR_EGRESS_DNS: "::1" })).toThrow(/EGRESS_DNS/);
  });

  test("weak secrets, a moving tag or a limit past its ceiling refuse to start", () => {
    expect(readSupervisorSettings({ ...base, SANDBOX_IDLE_MINUTES: "45" }).idleMs).toBe(45 * 60_000);
    expect(() => readSupervisorSettings({ ...base, SANDBOX_IDLE_MINUTES: "4" })).toThrow(/SANDBOX_IDLE_MINUTES/);
    expect(readSupervisorSettings(base)).toMatchObject({ deployment: "dev", port: 4300, limits: DEFAULT_LIMITS });
    expect(readSupervisorSettings({ ...base, SUPERVISOR_IMAGE: `sha256:${"e".repeat(64)}` }).image).toBe(`sha256:${"e".repeat(64)}`);
    expect(() => readSupervisorSettings({ ...base, SUPERVISOR_TOKEN: "short" })).toThrow();
    expect(() => readSupervisorSettings({ ...base, SUPERVISOR_MASTER_KEY: TOKEN })).toThrow();
    expect(() => readSupervisorSettings({ ...base, SUPERVISOR_IMAGE: "ownbot-agent-computer:latest" })).toThrow(/pinned/);
    expect(() => readSupervisorSettings({ ...base, SUPERVISOR_MEMORY_MB: "0" })).toThrow();
    expect(() => readSupervisorSettings({ ...base, SUPERVISOR_PIDS: "100000" })).toThrow();
  });

  test("firewall probe timeouts keep the defaults and fit within the provisioning deadline", () => {
    expect(readSupervisorSettings(base).egressProbeTimeouts).toEqual({ startMs: 10_000, resultMs: 5_000 });
    expect(readSupervisorSettings({
      ...base, SUPERVISOR_EGRESS_PROBE_START_TIMEOUT_MS: "20000", SUPERVISOR_EGRESS_PROBE_RESULT_TIMEOUT_MS: "10000",
    }).egressProbeTimeouts).toEqual({ startMs: 20_000, resultMs: 10_000 });
    expect(() => readSupervisorSettings({
      ...base, SUPERVISOR_EGRESS_PROBE_START_TIMEOUT_MS: "20001", SUPERVISOR_EGRESS_PROBE_RESULT_TIMEOUT_MS: "10000",
    })).toThrow(/SUPERVISOR_EGRESS_PROBE_RESULT_TIMEOUT_MS/);
  });
});

test("Web access fails closed before starting a bot computer when the firewall check fails", async () => {
  const memory = memoryEngine();
  const request = { ...ensureOf(1, 1), egress: { revision: 1, hosts: [], mode: "open" as const } };
  await expect(service(memory.engine).ensure(BOT, request)).rejects.toMatchObject({ code: "egress_firewall_required" });
  const names = resourceNames(config, BOT);
  expect(memory.containers.has(names.container)).toBe(false);
  expect(memory.containers.has(names.proxy)).toBe(false);
});

test("Web access uses a routed bridge and an open proxy, and switching off restores the internal bridge", async () => {
  const memory = memoryEngine({ firewall: true });
  const computers = service(memory.engine);
  const names = resourceNames(config, BOT);
  await computers.ensure(BOT, { ...ensureOf(1, 1), egress: { revision: 1, hosts: [], mode: "open" } });
  expect(memory.networks.get(names.network)).toMatchObject({ internal: false, bridgeName: names.routedBridge });
  expect(memory.networks.has(names.outbound)).toBe(false);
  expect(memory.containers.get(names.proxy)?.networks).toEqual([names.network]);
  expect(memory.calls.indexOf(`verifyWebAccessFirewall ${names.network} ${names.routedBridge}`)).toBeLessThan(memory.calls.indexOf(`startContainer ${names.container}`));
  expect(memory.containers.get(names.container)?.spec.body.Env).toEqual(expect.arrayContaining([
    "HTTP_PROXY=http://egress-proxy:4750", "HTTPS_PROXY=http://egress-proxy:4750", "NO_PROXY=",
  ]));
  expect(memory.containers.get(names.proxy)?.spec.body.Env).toEqual(['OWNBOT_EGRESS_POLICY={"revision":1,"hosts":[],"mode":"open"}']);

  await computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 2, revoke: true });
  await expect(computers.ensure(BOT, { ...ensureOf(1, 1), egress: { revision: 1, hosts: [], mode: "open" } })).rejects.toMatchObject({ code: "conflict" });
  await computers.ensure(BOT, ensureOf(2, 3));
  expect(memory.networks.get(names.network)).toMatchObject({ internal: true, bridgeName: names.internalBridge });
  expect(memory.containers.get(names.proxy)?.spec.body.Env).toEqual(['OWNBOT_EGRESS_POLICY={"revision":2,"hosts":["api.example.com"]}']);
});

describe("model gateway egress", () => {
  const names = resourceNames(config, BOT);
  const request = {
    ...ensureOf(1, 1), modelGateway: true, profile: "agent", agentProvider: "codex", skills: emptySkillSnapshot("codex"),
  } satisfies EnsureRequest;
  const open = { revision: 2, hosts: [], mode: "open" as const };

  function setup(firewall = true, id = "codex") {
    const memory = memoryEngine({ firewall });
    const release = inspectProviderRelease(id)!;
    const provider = providerVolumeNames(config.deployment, release);
    memory.volumes.set(provider.runtime, providerVolumeLabels(config.deployment, release.id, "runtime"));
    memory.volumes.set(provider.home, providerVolumeLabels(config.deployment, release.id, "home"));
    memory.engine.hasRunsc = async () => true;
    // Member computers start only once their shell reports namespace isolation.
    const ready = async () => ComputerHealthSchema.parse({ ready: true, guard: true, offline: true, proxy: true, workspace: true, shellIsolation: "namespace" });
    return { ...memory, computers: service(memory.engine, ready) };
  }

  test.each([
    { policy: "open", egress: open, routed: true },
    { policy: "empty allowlist", egress: { revision: 2, hosts: [] }, routed: false },
    { policy: "non-empty allowlist", egress: EGRESS, routed: true },
  ])("keeps the computer internal and applies the $policy proxy policy", async ({ egress, routed }) => {
    const { computers, networks, containers, calls } = setup(routed);
    await computers.ensure(BOT, { ...request, egress });

    expect(networks.get(names.network)).toMatchObject({ internal: true, bridgeName: names.internalBridge });
    const computer = containers.get(names.container)!;
    expect(computer.networks).toEqual([names.network]);
    expect((computer.spec as ComputerSpec).body.Env.some((entry) => entry.startsWith("OWNBOT_WEB_ACCESS="))).toBe(false);
    expect(containers.get(names.proxy)!.networks).toEqual(routed ? [names.network, names.outbound] : [names.network]);
    const proxyPolicy = { ...egress, deniedHosts: ["api.openai.com", "auth.openai.com", "chatgpt.com"] };
    expect(containers.get(names.proxy)!.spec.body.Env).toEqual([`OWNBOT_EGRESS_POLICY=${JSON.stringify(proxyPolicy)}`]);
    const firewallCall = `verifyWebAccessFirewall ${names.outbound} ${names.routedBridge}`;
    if (routed) {
      expect(networks.get(names.outbound)).toMatchObject({ internal: false, bridgeName: names.routedBridge });
      expect(calls).toContain(firewallCall);
      expect(calls.indexOf(firewallCall)).toBeLessThan(calls.indexOf(`connectNetwork ${names.outbound} ${names.proxy}`));
    } else {
      expect(networks.has(names.outbound)).toBe(false);
      expect(calls.some((call) => call.startsWith("verifyWebAccessFirewall "))).toBe(false);
    }
  });

  test.each([false, true])("preserves the bot allowlist and native search with member=%s", async (member) => {
    const { computers, networks, containers, calls } = setup(true, "opencode");
    const egress = {
      revision: 2, mode: "allowlist" as const,
      hosts: ["api.example.com", "api.opencode.ai", "auth.opencode.ai", "opencode.ai"],
      ...(member ? { memberUserId: OTHER_BOT } : {}),
    };
    await computers.ensure(BOT, {
      ...request, egress, agentProvider: "opencode", skills: emptySkillSnapshot("opencode"),
      ...(member ? { memberComputer: true as const } : {}),
    });

    const proxy = containers.get(names.proxy)!;
    expect(proxy.spec.body.Env).toEqual([`OWNBOT_EGRESS_POLICY=${JSON.stringify({
      revision: 2, hosts: ["api.example.com", "mcp.exa.ai", "models.opencode.ai"],
      deniedHosts: ["api.opencode.ai", "auth.opencode.ai", "opencode.ai"],
      ...(member ? { recordVisits: true } : {}),
    })}`]);
    expect(networks.get(names.outbound)).toMatchObject({ internal: false, bridgeName: names.routedBridge });
    expect(proxy.networks).toEqual([names.network, names.outbound]);
    const firewallCall = `verifyWebAccessFirewall ${names.outbound} ${names.routedBridge}`;
    expect(calls).toContain(firewallCall);
    expect(calls.indexOf(firewallCall)).toBeLessThan(calls.indexOf(`connectNetwork ${names.outbound} ${names.proxy}`));
    if (member) expect((containers.get(names.container)!.spec as ComputerSpec).body.HostConfig.Runtime).toBe("runsc");
  });

  const openScopes: Array<{ kind: string; scope: Partial<EnsureRequest>; member: boolean }> = [
    { kind: "member", scope: { memberComputer: true }, member: true },
    { kind: "Team", scope: { teamKey: "e".repeat(64), teamShared: true }, member: false },
    { kind: "shared workspace", scope: { ownerKey: STRANGER, sharedWorkspace: true }, member: false },
  ];
  test.each(openScopes)("routes $kind Web access through the firewalled gateway proxy", async ({ scope, member }) => {
    const { computers, networks, containers, calls } = setup();
    const egress = { ...open, ...(member ? { memberUserId: OTHER_BOT } : {}) };
    const target = resourceNames(config, BOT, scope.sharedWorkspace ? scope.ownerKey : undefined);
    await computers.ensure(BOT, { ...request, ...scope, egress });

    expect(networks.get(target.network)).toMatchObject({ internal: true, bridgeName: target.internalBridge });
    expect(networks.get(target.outbound)).toMatchObject({ internal: false, bridgeName: target.routedBridge });
    expect(containers.get(target.container)!.networks).toEqual([target.network]);
    expect(containers.get(target.proxy)!.networks).toEqual([target.network, target.outbound]);
    expect(containers.get(target.proxy)!.spec.body.Env).toEqual([`OWNBOT_EGRESS_POLICY=${JSON.stringify({
      ...open, deniedHosts: ["api.openai.com", "auth.openai.com", "chatgpt.com"], ...(member ? { recordVisits: true } : {}),
    })}`]);
    const firewallCall = `verifyWebAccessFirewall ${target.outbound} ${target.routedBridge}`;
    expect(calls).toContain(firewallCall);
    expect(calls.indexOf(firewallCall)).toBeLessThan(calls.indexOf(`connectNetwork ${target.outbound} ${target.proxy}`));
  });

  test("preserves provider and bot allowlist hosts without the model gateway", async () => {
    const { computers, networks, containers, calls } = setup(false, "opencode");
    await computers.ensure(BOT, { ...request, modelGateway: undefined, agentProvider: "opencode", skills: emptySkillSnapshot("opencode") });
    expect(networks.get(names.outbound)).toMatchObject({ internal: false, bridgeName: names.outboundBridge });
    expect(containers.get(names.proxy)!.networks).toEqual([names.network, names.outbound]);
    expect(containers.get(names.proxy)!.spec.body.Env).toEqual([`OWNBOT_EGRESS_POLICY=${JSON.stringify({
      revision: 2, hosts: ["api.example.com", "api.opencode.ai", "auth.opencode.ai", "mcp.exa.ai", "models.opencode.ai", "opencode.ai"],
    })}`]);
    expect(calls.some((call) => call.startsWith("verifyWebAccessFirewall "))).toBe(false);
  });

  test.each([
    { provider: "copilot", host: "api.openai.com" },
    { provider: "pi", host: "api.together.ai" },
  ])("excludes the $provider relay upstream from the bot's allowlist", async ({ provider, host }) => {
    const { computers, containers } = setup(true, provider);
    await computers.ensure(BOT, {
      ...request, agentProvider: provider, skills: emptySkillSnapshot(provider),
      egress: { revision: 2, hosts: ["api.example.com", host] },
    });
    const [env] = containers.get(names.proxy)!.spec.body.Env as string[];
    const policy = JSON.parse(env!.slice("OWNBOT_EGRESS_POLICY=".length));
    expect(policy.hosts).toEqual(["api.example.com"]);
    expect(policy.deniedHosts).toContain(host);
  });

  test("attaches a retained proxy that lacks its outbound route", async () => {
    const { computers, networks, containers } = setup();
    const first = await computers.ensure(BOT, { ...request, egress: open });
    const proxy = containers.get(names.proxy)!;
    const computer = containers.get(names.container)!;
    networks.delete(names.outbound);
    proxy.networks = [names.network];

    const next = await computers.ensure(BOT, { ...request, fence: 2, egress: open });

    expect(next).toMatchObject({ generation: first.generation, specHash: first.specHash, fresh: false });
    expect(containers.get(names.container)).toBe(computer);
    expect(containers.get(names.proxy)).toBe(proxy);
    expect(proxy.networks).toEqual([names.network, names.outbound]);
  });

  test.each([open, EGRESS])("fails closed without the host firewall for $hosts", async (egress) => {
    const { computers, networks, containers, calls } = setup(false);
    await expect(computers.ensure(BOT, { ...request, egress })).rejects.toMatchObject({ code: "egress_firewall_required" });
    expect(networks.has(names.outbound)).toBe(false);
    expect(containers.size).toBe(0);
    expect(calls.some((call) => call.startsWith("connectNetwork "))).toBe(false);
  });
});

test("a revoked generation cannot make a delayed first ensure", async () => {
  const memory = memoryEngine({ firewall: true });
  const computers = service(memory.engine);
  await expect(computers.stop(BOT, { ownerKey: OWNER, generation: 1, fence: 2, revoke: true })).rejects.toMatchObject({ code: "not_found" });
  await expect(computers.ensure(BOT, { ...ensureOf(1, 1), egress: { ...EGRESS, mode: "open" } })).rejects.toMatchObject({ code: "conflict" });
  expect(memory.containers.size).toBe(0);
});
