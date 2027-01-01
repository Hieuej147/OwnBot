import { PERSONAL_HOME_LABEL, type ProviderHomeStore } from "./provider-home-store.ts";
import { createHmac, randomUUID } from "node:crypto";
import { connect } from "node:net";
import { authorityPayload, COMPUTER_SESSIONS_HEADER, type ComputerHealth, ComputerHealthSchema, type EnsureRequest, type EnsureResponse, type InventoryEntry, RuntimeActivitySchema, SANDBOX_EGRESS_PROXY_PORT, type StopRequest, type SupervisorJobRequest, type WorkspaceRequest } from "../../../packages/contracts/src/sandbox.ts";
import { computerOwnerKey } from "../../../packages/contracts/src/sandbox-supervisor.node.ts";
import { attachDesktop, desktopAttached, desktopCloseKey, startDesktop, type DesktopAttach, type DesktopProbe } from "./desktop-start.ts";
import { type DockerEngine, EngineUnavailableError } from "./engine.ts";
import { inspectProviderRelease, modelGatewayDeniedHosts, providerVolumeLabels, providerVolumeNames, supportsModelGatewayComputer, supportsTeamLogin } from "./provider-lock.ts";
import { ProviderConfigError } from "./provider-config.ts";
import type { ProviderRuntimeCatalog } from "./provider-runtime-catalog.ts";
import { logEvent } from "../../../packages/contracts/src/logging/logger.ts";
import { ensureReadOnlyVolumes } from "./read-only-volumes.ts";
import { ensureSkillVolumes, planSkillMounts, SkillSnapshotError } from "./skills.ts";
import { createWorkspaceBackups, WorkspaceBackupError } from "./workspace-backups.ts";
import {
  COMPUTER_PORT,
  LABEL,
  type ResourceKind,
  type SupervisorConfig,
  type TeamWorkspace,
  cliStateVolume,
  computerSpec,
  computerToken,
  labelsMatch,
  ownerLabels,
  proxySpec,
  resourceNames,
} from "./spec.ts";

/** Fixed error codes the supervisor returns without exposing Docker errors. */
export class SupervisorError extends Error {
  constructor(readonly code: "conflict" | "busy" | "not_found" | "unavailable" | "too_large" | "insufficient_space" | "backup_failed" | "egress_firewall_required" | "skills_snapshot_invalid" | "provider_config_invalid" | "provider_not_installed" | "provider_pin_not_installed" | "provider_private_only") {
    super(code);
    this.name = "SupervisorError";
  }
}

/** How long ensure waits for a fresh computer's /health to say ready, and for a fresh proxy to listen. */
const READY_TIMEOUT_MS = 45_000;
const PROXY_READY_TIMEOUT_MS = 15_000;
const BROWSER_CLOSE_TIMEOUT_MS = 7_000;
const TEAM_RUNTIME_LIMIT = 2;

/** `now` starts the desktop with the computer, `lazy` on first use, `off` never. */
type DesktopBoot = "now" | "lazy" | "off";

export interface ComputerService {
  /**
   * Without `boot`, the computer can run a desktop but starts it only on first desktop use.
   * `{ desktop: true }` starts it with the computer; `{ desktop: false }` leaves it out entirely.
   */
  ensure(botId: string, request: EnsureRequest, boot?: { desktop: boolean }): Promise<EnsureResponse>;
  stop(botId: string, request: StopRequest): Promise<void>;
  workspace?(botId: string, request: WorkspaceRequest, signal: AbortSignal): Promise<unknown>;
  job?(botId: string, request: SupervisorJobRequest, signal: AbortSignal): Promise<Response>;
  list(): Promise<InventoryEntry[]>;
  listTeams(): Promise<Array<{ key: string; state: "starting" | "running" | "stopped"; runningBots: number }>>;
}

type Probe = (host: string, port: number, signal: AbortSignal) => Promise<boolean>;

/**
 * The supervisor manages computers on one Docker engine. Every
 * resource is found by the name derived from the bot id and used only when all its owner labels
 * match (another owner's resource under that name is a conflict: never adopted, never sent a
 * token). A request for an older generation than the one running is a conflict, so an old worker
 * cannot replace or stop the new generation. Calls for one bot run one at a time.
 *
 * Each bot has a computer bridge (internal for the allowlist, routed for Web access) and a
 * separate outbound bridge for its proxy in allowlist mode.
 * The proxy runs before the computer and is replaced whenever its generation or policy changes:
 * removing it closes every tunnel it carried (revocation). Without a running, listening proxy,
 * ensure fails "unavailable" (fail closed).
 */
export function createComputerService(options: {
  config: SupervisorConfig;
  engine: DockerEngine;
  backups?: ReturnType<typeof createWorkspaceBackups>;
  fetch?: typeof fetch;
  resolveProviderRuntime?: ProviderRuntimeCatalog["resolveInstalled"];
  prepareTeamLogin?: (release: NonNullable<ReturnType<typeof inspectProviderRelease>>) => Promise<boolean>;
  /** Whether the computer at host:port answers ready (its /health, proxy included); tests replace it. */
  ready?: (host: string, port: number, signal: AbortSignal, team: boolean, desktop: boolean) => Promise<boolean | ComputerHealth>;
  homes?: ProviderHomeStore;
  /** Whether the proxy at host:port accepts connections; tests replace it. */
  proxyReady?: Probe;
  /** Attaches a desktop started with the computer; tests replace it. */
  attachDesktop?: DesktopAttach;
  /** Whether a computer has an attached desktop to close on a graceful stop; tests replace it. */
  desktopAttached?: DesktopProbe;
  revokeScreen?: (botId: string, ownerKey: string) => void;
  screenInUse?: (botId: string, generation: number, activity: NonNullable<StopRequest["activity"]> | "maintenance", ownerKey: string) => boolean;
}): ComputerService & { isClosing(botId: string, generation: number, ownerKey: string): boolean } {
  const { config, engine, backups } = options;
  const ready = options.ready ?? ((...args) => waitReady(options.fetch ?? fetch, ...args));
  const proxyReady = options.proxyReady ?? waitListening;
  const attach = options.attachDesktop ?? attachDesktop;
  const attached = options.desktopAttached ?? desktopAttached;
  const locks = new Map<string, Promise<unknown>>();
  const teamBoots = new Map<string, Set<string>>();
  const teamLabels = { [LABEL.managed]: "true", [LABEL.deployment]: config.deployment, [LABEL.kind]: "team-workspace" };
  const computerLabels = { [LABEL.managed]: "true", [LABEL.deployment]: config.deployment, [LABEL.kind]: "computer" };
  const teamVolumePrefix = `ownbot-${config.deployment}-team-`;
  // A delayed ensure from an invalidated database lease must not reopen the old network mode.
  const gracefulStops = new Map<string, Set<AbortController>>();
  const closing = new Map<string, number>();
  const fences = new Map<string, { generation: number; fence: number }>();
  const egressRevisions = new Map<string, { generation: number; revision: number }>();
  const revokedGenerations = new Map<string, number>();

  function advanceFence(request: Pick<EnsureRequest, "ownerKey" | "generation" | "fence">, botId: string, labels?: Record<string, string>) {
    const key = `${request.ownerKey}:${botId}`;
    const previous = fences.get(key);
    const generation = Number(labels?.[LABEL.generation] ?? 0);
    const fence = Number(labels?.[LABEL.fence] ?? 0);
    if (request.generation < generation || (request.generation === generation && request.fence < fence) ||
        (previous && (request.generation < previous.generation || (request.generation === previous.generation && request.fence < previous.fence)))) {
      throw new SupervisorError("conflict");
    }
    fences.set(key, { generation: request.generation, fence: request.fence });
  }

  /** Runs `task` after the bot's previous one. */
  const serial = <T>(botId: string, task: () => Promise<T>): Promise<T> => {
    const previous = locks.get(botId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    locks.set(botId, next);
    void next.finally(() => {
      if (locks.get(botId) === next) locks.delete(botId);
    }).catch(() => {});
    return next;
  };

  const guarded = async <T>(task: () => Promise<T>): Promise<T> => {
    try {
      return await task();
    } catch (error) {
      if (error instanceof SupervisorError) throw error;
      if (error instanceof WorkspaceBackupError) throw new SupervisorError(error.code);
      if (error instanceof SkillSnapshotError) throw new SupervisorError("skills_snapshot_invalid");
      if (error instanceof ProviderConfigError) throw new SupervisorError("provider_config_invalid");
      if (error instanceof EngineUnavailableError) throw new SupervisorError("unavailable");
      throw error;
    }
  };

  const snapshotKinds = ["skills", "provider-config"] as const;
  async function cleanSnapshotVolumes(ownerKey: string, botId: string, keep: readonly string[] = []) {
    for (const kind of snapshotKinds) {
      try {
        const names = await engine.listVolumes(ownerLabels(config, ownerKey, botId, kind));
        for (const name of names) if (!keep.includes(name)) await engine.removeVolume(name);
      } catch {
        logEvent({ event: kind === "skills" ? "supervisor.skills_volume_cleanup_failed" : "supervisor.provider_config_volume_cleanup_failed", botId });
      }
    }
  }

  /** The bot's container of `kind`: null when absent; another owner's is a conflict. */
  const owned = async (name: string, ownerKey: string, botId: string, kind: ResourceKind) => {
    const found = await engine.inspectContainer(name);
    if (found && !labelsMatch(found.labels, ownerLabels(config, ownerKey, botId, kind))) throw new SupervisorError("conflict");
    return found;
  };

  const selectedWorkspace = async (botId: string, ownerKey: string, base: string) => {
    const selected = await backups?.selection({ botId, ownerKey });
    return selected ? `${base}-${selected}` : base;
  };
  const checkMaintenanceFence = async (botId: string, request: { ownerKey: string; generation: number; fence: number }) => {
    const maintenance = await backups?.maintenanceFence({ botId, ownerKey: request.ownerKey });
    if (maintenance && (request.fence < maintenance.fence ||
      (request.fence === maintenance.fence && request.generation <= maintenance.generation))) throw new SupervisorError("conflict");
  };

  const existingNames = async (botId: string, ownerKey: string) => {
    const scoped = resourceNames(config, botId, ownerKey);
    const shared = Boolean(await engine.inspectContainer(scoped.container) || await engine.inspectContainer(scoped.proxy));
    return shared ? scoped : resourceNames(config, botId);
  };

  const saveWorkspace = async (botId: string, ownerKey: string, volume: string, signal: AbortSignal, revision = randomUUID()) => {
    if (!backups || !engine.workspaceArchive) throw new SupervisorError("unavailable");
    const found = await engine.inspectVolume(volume);
    if (!found) throw new SupervisorError("not_found");
    if (!labelsMatch(found.labels, ownerLabels(config, ownerKey, botId, "workspace"))) throw new SupervisorError("not_found");
    await engine.workspaceArchive(config.image, volume, signal, { export: (bytes) => backups.save({ botId, ownerKey }, revision, bytes, volume) });
  };

  type Runtime = NonNullable<Awaited<ReturnType<typeof owned>>>;
  async function runtimeRequest(botId: string, ownerKey: string, runtime: Runtime, path: string, signal: AbortSignal, body?: (token: string) => unknown) {
    if (!runtime.running || !runtime.ip) throw new SupervisorError("not_found");
    const generation = Number(runtime.labels[LABEL.generation]);
    const token = computerToken(config, ownerKey, botId, generation, runtime.labels[LABEL.boot]);
    return (options.fetch ?? fetch)(`http://${runtime.ip}:${COMPUTER_PORT}${path}`, {
      method: body ? "POST" : "GET", redirect: "error", signal,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body(token)) } : {}),
    }).catch(() => { throw new SupervisorError("unavailable"); });
  }

  async function runtimeActivity(botId: string, ownerKey: string, runtime: Runtime, name: string): Promise<{ active: boolean; retiring?: boolean; sessionCapacity?: number }> {
    if (!runtime.running) return { active: false, retiring: true };
    if (!options.fetch) return { active: false };
    try {
      const response = await runtimeRequest(botId, ownerKey, runtime, "/jobs/activity", AbortSignal.timeout(3_000));
      if (response.status === 404) { await response.body?.cancel(); return { active: false }; } // Older computer images.
      const activity = RuntimeActivitySchema.safeParse(await response.json().catch(() => null));
      if (!response.ok || !activity.success) throw new SupervisorError("unavailable");
      const { active, retiring } = activity.data;
      const capacity = response.headers.get(COMPUTER_SESSIONS_HEADER);
      return { active, retiring, ...(capacity && /^[1-8]$/.test(capacity) ? { sessionCapacity: Number(capacity) } : {}) };
    } catch (error) {
      // A retiring process can exit between Docker inspection and this request.
      const current = await owned(name, ownerKey, botId, "computer");
      if (!current || (current.instance === runtime.instance && !current.running)) return { active: false, retiring: true };
      throw error;
    }
  }
  const runtimeInUse = async (...args: Parameters<typeof runtimeActivity>) => (await runtimeActivity(...args)).active;

  /**
   * The bot's bridge of this kind, created when absent. One of this owner's made with other options
   * (an older spec) is removed with what is attached to it and made again; `onReplace` says so.
   */
  const ensureNetwork = async (name: string, labels: Record<string, string>, internal: boolean, bridgeName: string, onReplace: () => Promise<void>): Promise<void> => {
    const network = await engine.inspectNetwork(name);
    if (network && !labelsMatch(network.labels, labels)) throw new SupervisorError("conflict");
    if (network && (network.internal !== internal || network.bridgeName !== bridgeName)) {
      await onReplace();
      await engine.removeNetwork(name);
    } else if (network) {
      return;
    }
    await engine.createNetwork(name, labels, { internal, bridgeName });
  };

  async function withTeam(runtime: string, key: string, shared: boolean, boot: (team: TeamWorkspace) => Promise<EnsureResponse>): Promise<EnsureResponse> {
    const volume = `${teamVolumePrefix}${key}`;
    const pending = await serial(`team:${key}`, async () => {
      const starting = teamBoots.get(key) ?? new Set<string>();
      // Count a boot transitioning to running even if it completes during the Docker inventory call.
      const occupied = new Set(starting);
      const live = await engine.listContainers({ ...computerLabels, [LABEL.team]: key });
      for (const member of live) {
        const { [LABEL.owner]: ownerKey, [LABEL.bot]: botId } = member.labels;
        if (ownerKey && botId && ["running", "paused", "restarting"].includes(member.state)) occupied.add(`${ownerKey}:${botId}`);
      }
      if (!occupied.has(runtime) && occupied.size >= TEAM_RUNTIME_LIMIT) throw new SupervisorError("busy");
      const labels = { ...teamLabels, [LABEL.team]: key };
      const existing = await engine.inspectVolume(volume);
      if (existing && !labelsMatch(existing.labels, labels)) throw new SupervisorError("conflict");
      if (!existing) await engine.createVolume(volume, labels);
      starting.add(runtime);
      teamBoots.set(key, starting);
      return starting;
    });
    try {
      return await boot({ key, ...(shared ? { sharedVolume: volume } : {}) });
    } finally {
      pending.delete(runtime);
      if (pending.size === 0) teamBoots.delete(key);
    }
  }

  const ensure = async (botId: string, request: EnsureRequest, desktopBoot: DesktopBoot, team?: TeamWorkspace): Promise<EnsureResponse> => {
    const ensureStart = performance.now();
    const desktop = desktopBoot !== "off";
    const memberUserId = request.egress.memberUserId;
    if (memberUserId && (request.sharedWorkspace || request.ownerKey !== computerOwnerKey(config.deployment, memberUserId, botId))) {
      throw new SupervisorError("conflict");
    }
    const memberWeb = Boolean(memberUserId && request.egress.mode === "open");
    const names = resourceNames(config, botId, request.sharedWorkspace ? request.ownerKey : undefined);
    if (request.generation <= (revokedGenerations.get(`${request.ownerKey}:${botId}`) ?? 0)) throw new SupervisorError("conflict");
    await checkMaintenanceFence(botId, request);
    names.volume = await selectedWorkspace(botId, request.ownerKey, names.volume);
    const memberRuntime = request.memberComputer ? config.memberRuntime ?? "runsc" : undefined;
    await engine.ping();
    if (memberRuntime === "runsc" && !await engine.hasRunsc?.().catch(() => false)) throw new SupervisorError("unavailable");
    if (!(await engine.imageExists(config.image)) || !(await engine.imageExists(config.proxyImage))) throw new SupervisorError("unavailable");
    // An older generation's computer or proxy is never touched by an old worker's request.
    const existing = await owned(names.container, request.ownerKey, botId, "computer");
    const existingProxy = await owned(names.proxy, request.ownerKey, botId, "proxy");
    advanceFence(request, botId, existing?.labels);
    for (const found of [existing, existingProxy]) {
      if (found && !(Number(found.labels[LABEL.generation]) <= request.generation)) throw new SupervisorError("conflict");
    }
    // Old member Team computers could hold a mounted key. They cannot be rejoined.
    const legacyShared = existing?.labels[LABEL.team] && !existing.labels[LABEL.teamWorkspace];
    if (legacyShared && request.join) throw new SupervisorError("busy");
    if (!legacyShared && existing && existing.labels[LABEL.generation] === String(request.generation) && existing.labels[LABEL.team] !== team?.key) {
      throw new SupervisorError("conflict");
    }

    const running = !legacyShared && existing?.running && existing.ip ? existing : undefined;
    const sameGeneration = running?.labels[LABEL.generation] === String(request.generation);
    // A newer generation means the database retired the old runtime: it is replaced even if it no longer answers.
    const runningActivity = running && sameGeneration ? await runtimeActivity(botId, request.ownerKey, running, names.container) : undefined;
    if (runningActivity?.retiring && (request.join || runningActivity.active)) throw new SupervisorError("busy");
    const protectRuntime = request.join || runningActivity?.active;
    const runningGateway = running?.labels[LABEL.modelGateway] === "true";
    const modelGateway = request.modelGateway === true || Boolean(protectRuntime && runningGateway && !request.profile);
    const webAccess = !modelGateway && !memberWeb && request.egress.mode === "open";
    const gatewayOwner = modelGateway && !memberUserId && !request.memberComputer && !request.sharedWorkspace && !team;
    if (protectRuntime && running && (
      runningGateway !== modelGateway ||
      running.labels[LABEL.memberRuntime] !== memberRuntime ||
      running.labels[LABEL.workspace] !== names.volume || running.labels[LABEL.image] !== config.image ||
      running.labels[LABEL.webAccess] !== String(webAccess) ||
      (existingProxy?.labels[LABEL.webAccess] === "true") !== memberWeb ||
      running.labels[LABEL.teamWorkspace] !== team?.sharedVolume
    )) throw new SupervisorError("busy");
    if (protectRuntime && (!sameGeneration || !running)) throw new SupervisorError("busy");
    if (protectRuntime && running && request.profile &&
        (running.labels[LABEL.profile] !== request.profile || running.labels[LABEL.provider] !== request.agentProvider)) {
      throw new SupervisorError("busy");
    }
    const personal = request.personalProviderHome;
    const activePersonal = running?.labels[PERSONAL_HOME_LABEL];
    if (personal && (!options.homes || team || request.sharedWorkspace ||
        computerOwnerKey(config.deployment, personal.userId, botId) !== request.ownerKey)) throw new SupervisorError("conflict");
    if (protectRuntime && request.agentProvider && activePersonal !== personal?.homeRef) throw new SupervisorError("busy");
    const provider = protectRuntime ? running?.labels[LABEL.provider] : request.agentProvider;
    const version = protectRuntime ? running?.labels[LABEL.providerVersion] : request.agentVersion;
    const pinned = provider && modelGateway && !gatewayOwner ? inspectProviderRelease(provider) : undefined;
    const release = provider ? await (options.resolveProviderRuntime ?? inspectProviderRelease)(provider, version ?? pinned?.version) : undefined;
    if (provider && !release) throw new SupervisorError(pinned && (!version || version === pinned.version)
      ? "provider_pin_not_installed" : "provider_not_installed");
    if (modelGateway && (!release || !supportsModelGatewayComputer(release, gatewayOwner))) throw new SupervisorError("provider_private_only");
    if (!modelGateway && team && request.profile === "agent" && (request.sharedWorkspace || !release || !supportsTeamLogin(release))) throw new SupervisorError("provider_private_only");
    const personalVolume = personal && release ? await options.homes!.resolve(release.id, personal) : undefined;
    if (personal && !personalVolume) throw new SupervisorError("not_found");
    const personalHome = personal && personalVolume ? { volume: personalVolume, ref: personal.homeRef } : undefined;
    const joiningPersonal = Boolean(protectRuntime && activePersonal && !personal);
    const skillPlan = protectRuntime ? undefined : planSkillMounts(config, request.ownerKey, botId, release?.id, request.skills);
    if (release) {
      const volumes = providerVolumeNames(config.deployment, release);
      for (const kind of personal || joiningPersonal || modelGateway ? ["runtime"] as const : ["runtime", "home"] as const) {
        const found = await engine.inspectVolume(volumes[kind]);
        if (!found) {
          if (kind === "home") throw new SupervisorError("unavailable");
          throw new SupervisorError(pinned?.version === release.version ? "provider_pin_not_installed" : "provider_not_installed");
        }
        if (!labelsMatch(found.labels, providerVolumeLabels(config.deployment, release.id, kind))) throw new SupervisorError("conflict");
      }
    }

    // The two persistent volumes are independently scoped to this owner and bot.
    const persistent: Array<[string, ResourceKind]> = [[names.volume, "workspace"], [names.browserProfile, "browser-profile"]];
    if (modelGateway && release) persistent.push([cliStateVolume(names, release.id + "-gateway"), "cli-state"]);
    else if (team && release) {
      if (!options.prepareTeamLogin) throw new SupervisorError("unavailable");
      if (!await options.prepareTeamLogin(release).catch(() => { throw new ProviderConfigError(); })) {
        throw new SupervisorError("provider_private_only");
      }
      persistent.push([cliStateVolume(names, release.id), "cli-state"]);
    }
    for (const [name, kind] of persistent) {
      const labels = ownerLabels(config, request.ownerKey, botId, kind);
      const volume = await engine.inspectVolume(name);
      if (volume && !labelsMatch(volume.labels, labels)) throw new SupervisorError("conflict");
      if (!volume) await engine.createVolume(name, labels);
    }

    let replaced = false;
    const removeAttached = async () => {
      if (protectRuntime) throw new SupervisorError("busy");
      replaced = true;
      options.revokeScreen?.(botId, request.ownerKey);
      await engine.removeContainer(names.container);
      await engine.removeContainer(names.proxy);
    };
    const bridgeName = webAccess ? names.routedBridge : names.internalBridge;
    await ensureNetwork(names.network, ownerLabels(config, request.ownerKey, botId, "network"), !webAccess, bridgeName, removeAttached);
    if (webAccess && !(await engine.verifyWebAccessFirewall(names.network, bridgeName, config.image, memberRuntime).catch(() => false))) {
      await Promise.allSettled([engine.removeContainer(names.container), engine.removeContainer(names.proxy)]);
      await engine.removeNetwork(names.network).catch(() => {});
      await cleanSnapshotVolumes(request.ownerKey, botId);
      throw new SupervisorError("egress_firewall_required");
    }
    // Keep the bot's policy and add the provider hosts needed by the CLI. Gateway sessions can
    // reach public tool hosts directly and use the relay for model traffic.
    const deniedHosts = release && modelGateway ? modelGatewayDeniedHosts(release) : [];
    const providerHosts = modelGateway ? release?.publicHosts : release?.hosts;
    const hosts = request.egress.mode === "open" ? []
      : providerHosts ? [...new Set([...request.egress.hosts, ...providerHosts])]
        .filter((host) => !deniedHosts.includes(host)).sort() : request.egress.hosts;
    const egress = { ...request.egress, hosts, deniedHosts };
    const gatewayProxyOutbound = modelGateway && (egress.mode === "open" || hosts.length > 0);
    const firewalledProxy = memberWeb || gatewayProxyOutbound;
    const proxyOutbound = firewalledProxy || (!webAccess && !modelGateway);
    const outboundLabels = ownerLabels(config, request.ownerKey, botId, "outbound");
    let detachedProxy = false;
    if (!proxyOutbound) {
      const previousOutbound = await engine.inspectNetwork(names.outbound);
      if (previousOutbound && labelsMatch(previousOutbound.labels, outboundLabels)) {
        if (modelGateway && existingProxy) {
          await engine.removeContainer(names.proxy);
          detachedProxy = true;
        }
        await engine.removeNetwork(names.outbound);
      }
    } else {
      // A member with Web access or an online gateway computer reaches the firewalled routed bridge through its proxy.
      const outboundBridge = firewalledProxy ? names.routedBridge : names.outboundBridge;
      await ensureNetwork(names.outbound, outboundLabels, false, outboundBridge, removeAttached);
      if (firewalledProxy && !(await engine.verifyWebAccessFirewall(names.outbound, outboundBridge, config.image).catch(() => false))) {
        await Promise.allSettled([engine.removeContainer(names.container), engine.removeContainer(names.proxy)]);
        await engine.removeNetwork(names.outbound).catch(() => {});
        await cleanSnapshotVolumes(request.ownerKey, botId);
        throw new SupervisorError("egress_firewall_required");
      }
    }

    // Keep the proxy only when it is running, belongs to this generation and enforces the current policy.
    const proxy = proxySpec(config, request.ownerKey, botId, request.generation, egress, names, memberRuntime);
    const currentProxy = replaced || detachedProxy ? null : existingProxy;
    const key = `${request.ownerKey}:${botId}`;
    const previousEgress = egressRevisions.get(key);
    const currentProxyRevision = currentProxy?.labels[LABEL.generation] === String(request.generation)
      ? Number(currentProxy.labels[LABEL.egressRevision] ?? 0) : 0;
    const enforcedRevision = Math.max(currentProxyRevision, previousEgress?.generation === request.generation ? previousEgress.revision : 0);
    const staleEgress = egress.revision < enforcedRevision;
    // Shared workers send the same lifecycle fence. A delayed ensure must not restore a revoked host.
    if (staleEgress && (!currentProxy?.running || currentProxyRevision < enforcedRevision ||
        currentProxy.labels[LABEL.memberRuntime] !== memberRuntime)) throw new SupervisorError("unavailable");
    if (!staleEgress) egressRevisions.set(key, { generation: request.generation, revision: egress.revision });
    const proxyKept =
      currentProxy !== null &&
      currentProxy.running &&
      currentProxy.labels[LABEL.memberRuntime] === memberRuntime &&
      (proxyOutbound || Object.keys(currentProxy.networks).every((name) => name === names.network)) &&
      currentProxy.labels[LABEL.generation] === String(request.generation) &&
      ((!memberUserId && !modelGateway && staleEgress) || currentProxy.labels[LABEL.egress] === proxy.policyHash);
    if (gatewayProxyOutbound && proxyKept && !currentProxy.networks[names.outbound]) {
      // Existing gateway proxies can gain the verified route without changing their policy or internal address.
      await engine.connectNetwork(names.outbound, names.proxy);
    }
    let proxyMs = 0;
    let proxyAddress = proxyKept ? currentProxy.networks[names.network] : undefined;
    if (!proxyKept) {
      // Removing the old proxy closes every tunnel it carried: a revoked host is unreachable from here on.
      if (currentProxy) await engine.removeContainer(names.proxy);
      const proxyStart = performance.now();
      await engine.createContainer(proxy);
      if (proxyOutbound) await engine.connectNetwork(names.outbound, names.proxy);
      await engine.startContainer(names.proxy);
      const started = await engine.inspectContainer(names.proxy);
      const address = started?.networks[names.network];
      if (!started?.running || !address || (!proxyOutbound && Object.keys(started.networks).some((name) => name !== names.network)) ||
          !(await proxyReady(address, SANDBOX_EGRESS_PROXY_PORT, AbortSignal.timeout(PROXY_READY_TIMEOUT_MS)))) {
        await engine.removeContainer(names.proxy);
        throw new SupervisorError("unavailable");
      }
      proxyAddress = address;
      proxyMs = Math.round(performance.now() - proxyStart);
      logEvent({ event: "supervisor.proxy_started", botId, generation: request.generation, egressRevision: egress.revision, hosts: egress.hosts.length });
    }

    const spec = computerSpec(config, { ownerKey: request.ownerKey, botId, generation: request.generation,
      profile: request.profile, release, personalHome, webAccess, skillMounts: skillPlan?.mounts, names, team, desktop, proxyAddress, modelGateway, memberComputer: request.memberComputer });
    const providerConfig = spec.providerConfig?.mounts.length ? spec.providerConfig : undefined;
    const verifyMounts = async () => {
      if (providerConfig) {
        await engine.verifyReadOnlyMounts(names.container, providerConfig.mounts).catch(() => { throw new ProviderConfigError(); });
      }
      if (spec.credentialMount) {
        await engine.verifyReadOnlyMounts(names.container, [{ ...spec.credentialMount, directory: true }]).catch(() => { throw new ProviderConfigError(); });
      }
    };
    const current = replaced ? null : existing;
    let fresh = true;
    if (current) {
      const running = Number(current.labels[LABEL.generation]);
      if (running === request.generation && current.running && !runningActivity?.retiring && current.labels[LABEL.spec] === spec.specHash && current.ip) {
        fresh = false;
      } else if (protectRuntime && sameGeneration && current.ip && (!request.profile || current.labels[LABEL.profile])) {
        await verifyMounts();
        return {
          providerRef: names.container, generation: request.generation, endpoint: { host: current.ip, port: COMPUTER_PORT },
          token: computerToken(config, request.ownerKey, botId, request.generation, current.labels[LABEL.boot]),
          specHash: current.labels[LABEL.spec]!, fresh: false, sessionCapacity: runningActivity?.sessionCapacity,
          agentVersion: current.labels[LABEL.providerVersion],
        };
      } else {
        if (protectRuntime) throw new SupervisorError("busy");
        // An older generation, another spec or a stopped container: removed before the new one exists.
        options.revokeScreen?.(botId, request.ownerKey);
        await engine.removeContainer(names.container);
        logEvent({ event: "supervisor.computer_replaced", botId, from: running, to: request.generation });
      }
    }
    const boot = fresh ? randomUUID() : current?.labels[LABEL.boot];
    const token = computerToken(config, request.ownerKey, botId, request.generation, boot);
    let volumesMs = 0;
    let containerMs = 0;
    try {
      const volumesStart = performance.now();
      if (!protectRuntime && skillPlan && release) await ensureSkillVolumes(engine, config, request.ownerKey, botId, release, skillPlan, names);
      if (!protectRuntime && providerConfig && release) {
        await ensureReadOnlyVolumes(engine, config.image, `${names.container}-provider-config`,
          ownerLabels(config, request.ownerKey, botId, "provider-config"), providerConfig,
          modelGateway ? cliStateVolume(names, release.id + "-gateway") : team ? cliStateVolume(names, release.id) : personalVolume ?? providerVolumeNames(config.deployment, release).home, names.volume).catch(() => { throw new ProviderConfigError(); });
      }
      volumesMs = Math.round(performance.now() - volumesStart);
      if (fresh) {
        try {
          spec.body.Labels[LABEL.boot] = boot!;
          spec.body.Labels[LABEL.fence] = String(request.fence);
          const containerStart = performance.now();
          await engine.createContainer(spec);
          await engine.startContainer(names.container, `${token}\n`);
          containerMs = Math.round(performance.now() - containerStart);
        } catch (error) {
          if (providerConfig) throw new ProviderConfigError();
          throw skillPlan ? new SkillSnapshotError() : error;
        }
      }
      await verifyMounts();
    } catch (error) {
      if (fresh) {
        await Promise.allSettled([engine.removeContainer(names.container), engine.removeContainer(names.proxy)]);
        await cleanSnapshotVolumes(request.ownerKey, botId);
      }
      throw error;
    }
    const started = await engine.inspectContainer(names.container);
    const bootDesktop = async (ip: string) => {
      const target = { container: names.container, origin: `http://${ip}:${COMPUTER_PORT}`, token, botId, ownerKey: request.ownerKey, generation: request.generation };
      return startDesktop(engine, config, target, attach).catch(() => false);
    };
    const readyStart = performance.now();
    const health = fresh && started?.running && started.ip
      ? await ready(started.ip, COMPUTER_PORT, AbortSignal.timeout(READY_TIMEOUT_MS), team !== undefined, false)
      : false;
    if (typeof health === "object" && health.shellIsolation === "none") {
      logEvent({ event: "supervisor.shell_isolation_unavailable", botId, generation: request.generation });
    }
    const memberJailReady = !memberRuntime || (typeof health === "object" &&
      (health.shellIsolation === "namespace" || (memberRuntime === "runc" && health.shellIsolation === "landlock")));
    const readyMs = Math.round(performance.now() - readyStart);
    if (!started?.running || !started.ip || (fresh && (!health || !memberJailReady
        || (desktopBoot === "now" && !(await bootDesktop(started.ip)))))) {
      // It never became ready (guard missing, kernel without openat2, no proxy, ...): nothing is left running.
      await engine.removeContainer(names.container);
      await engine.removeContainer(names.proxy);
      await cleanSnapshotVolumes(request.ownerKey, botId);
      logEvent({ event: "supervisor.computer_not_ready", botId, generation: request.generation });
      throw new SupervisorError("unavailable");
    }
    if (fresh) logEvent({
      event: "supervisor.computer_started", botId, generation: request.generation, fresh,
      proxyMs, volumesMs, containerMs, readyMs, totalMs: Math.round(performance.now() - ensureStart),
    });
    const activity = fresh ? await runtimeActivity(botId, request.ownerKey, started, names.container) : runningActivity;
    if (fresh && activity?.retiring) throw new SupervisorError("busy");
    await cleanSnapshotVolumes(request.ownerKey, botId, [...skillPlan?.volumes ?? [], ...providerConfig?.volumes ?? []].map(({ name }) => name));
    return {
      providerRef: names.container,
      generation: request.generation,
      endpoint: { host: started.ip, port: COMPUTER_PORT },
      token,
      specHash: spec.specHash,
      fresh,
      sessionCapacity: activity?.sessionCapacity,
      ...(release ? { agentVersion: release.version } : {}),
    };
  };

  const stop = async (botId: string, request: StopRequest, aborted: AbortSignal, maintenance = false): Promise<void> => {
    if (!maintenance) await checkMaintenanceFence(botId, request);
    const names = await existingNames(botId, request.ownerKey);
    const existing = await owned(names.container, request.ownerKey, botId, "computer");
    const proxy = await owned(names.proxy, request.ownerKey, botId, "proxy");
    advanceFence(request, botId, existing?.labels);
    // A newer generation is not this caller's to stop.
    for (const found of [existing, proxy]) {
      if (found && Number(found.labels[LABEL.generation]) > request.generation) throw new SupervisorError("conflict");
    }
    if (request.ifExited && existing?.running) throw new SupervisorError("busy");
    if (request.revoke) {
      const key = `${request.ownerKey}:${botId}`;
      revokedGenerations.set(key, Math.max(request.generation, revokedGenerations.get(key) ?? 0));
    }
    if (existing) {
      const generation = Number(existing.labels[LABEL.generation]);
      const key = `${request.ownerKey}:${botId}`;
      if (!maintenance) closing.set(key, generation);
      try {
        const activity = request.revoke ? undefined : await runtimeActivity(botId, request.ownerKey, existing, names.container);
        if (activity?.active || (!activity?.retiring && request.activity && !request.revoke &&
            options.screenInUse?.(botId, generation, request.activity, request.ownerKey))) {
          throw new SupervisorError("busy");
        }
        options.revokeScreen?.(botId, request.ownerKey);
        // A desktop that was never started has no browser profile to flush.
        if (existing.running && !activity?.retiring && request.graceful && !request.revoke && generation === request.generation && !aborted.aborted &&
            existing.ip && await attached(`http://${existing.ip}:${COMPUTER_PORT}`)) {
          const signal = AbortSignal.any([aborted, AbortSignal.timeout(BROWSER_CLOSE_TIMEOUT_MS)]);
          const closed = await waitForBrowserClose(signal, () => engine.closeBrowser(names.container, generation, desktopCloseKey(config, botId, request.ownerKey, generation), signal));
          if (!closed) logEvent({ event: "supervisor.browser_close_failed", botId, generation });
        }
        await engine.removeContainer(names.container);
        logEvent({ event: "supervisor.computer_removed", botId, generation });
      } finally {
        if (!maintenance) closing.delete(key);
      }
    }
    // The proxy goes with the computer, and with it every open tunnel.
    if (proxy) await engine.removeContainer(names.proxy);
    for (const [network, kind] of [[names.network, "network"], [names.outbound, "outbound"]] as const) {
      const found = await engine.inspectNetwork(network);
      if (found && labelsMatch(found.labels, ownerLabels(config, request.ownerKey, botId, kind))) await engine.removeNetwork(network);
    }
    // The workspace and browser profile stay.
    for (const kind of snapshotKinds) {
      const helper = `${names.container}-${kind}`;
      if (await owned(helper, request.ownerKey, botId, kind)) await engine.removeContainer(helper);
    }
    await cleanSnapshotVolumes(request.ownerKey, botId);
    if (!existing && !proxy) throw new SupervisorError("not_found");
    if (!maintenance && request.graceful && !aborted.aborted && backups && engine.workspaceArchive) {
      // Suspension can proceed under disk pressure. The earlier archive and private volume still exist.
      await selectedWorkspace(botId, request.ownerKey, names.volume)
        .then((volume) => saveWorkspace(botId, request.ownerKey, volume, AbortSignal.any([aborted, AbortSignal.timeout(10_000)])))
        .catch(() => logEvent({ event: "supervisor.workspace_backup_failed", botId, generation: request.generation }));
    }
  };

  const workspace = async (botId: string, request: WorkspaceRequest, signal: AbortSignal) => {
    if (!backups || !engine.workspaceArchive) throw new SupervisorError("unavailable");
    signal.throwIfAborted();
    const { ownerKey, generation, operation } = request;
    const scope = { ownerKey, botId };
    const names = resourceNames(config, botId, request.sharedWorkspace ? ownerKey : undefined);
    const existing = await owned(names.container, ownerKey, botId, "computer").catch((error) => {
      if (error instanceof SupervisorError && error.code === "conflict") throw new SupervisorError("not_found");
      throw error;
    });
    const currentGeneration = Number(existing?.labels[LABEL.generation] ?? generation);
    if (currentGeneration > generation) throw new SupervisorError("conflict");
    if (operation.action === "revisions") return backups.revisions(scope);
    if (operation.action === "list" || operation.action === "preview") {
      if (existing?.running) throw new SupervisorError("busy");
      const volume = await selectedWorkspace(botId, ownerKey, names.volume);
      const current = await engine.inspectVolume(volume);
      if (current) {
        if (!labelsMatch(current.labels, ownerLabels(config, ownerKey, botId, "workspace"))) throw new SupervisorError("not_found");
        if (!engine.readWorkspace) throw new SupervisorError("unavailable");
        return engine.readWorkspace(config.image, volume, operation, signal);
      }
      const path = operation.path.split("/").filter((part) => part && part !== ".").join("/") || ".";
      return operation.action === "list" ? backups.list(scope, path, volume) : backups.preview(scope, path, volume);
    }

    const key = `${ownerKey}:${botId}`;
    await checkMaintenanceFence(botId, request);
    if (generation <= (revokedGenerations.get(key) ?? 0) ||
        (fences.get(key)?.generation === generation && fences.get(key)!.fence >= request.fence)) throw new SupervisorError("conflict");
    advanceFence(request, botId, existing?.labels);
    const labels = ownerLabels(config, ownerKey, botId, "workspace");
    const volume = await selectedWorkspace(botId, ownerKey, names.volume);
    const current = await engine.inspectVolume(volume);
    if (current && !labelsMatch(current.labels, labels)) throw new SupervisorError("not_found");
    const revision = operation.action === "recover" ? operation.revision ?? (await backups.revisions(scope))[0]?.id : undefined;
    if (operation.action === "recover" && !revision) throw new SupervisorError("not_found");
    const replacement = operation.action === "update" ? undefined : randomUUID();
    const staged = replacement && `${names.volume}-${replacement}`;
    closing.set(key, currentGeneration);
    let published = false;
    try {
      if (existing && options.screenInUse?.(botId, currentGeneration, "maintenance", ownerKey)) throw new SupervisorError("busy");
      if (existing && await runtimeInUse(botId, ownerKey, existing, names.container)) throw new SupervisorError("busy");
      try {
        await backups.fenceMaintenance(scope, generation, request.fence);
        // Collect inactive staged volumes from an interrupted supervisor before allocating another.
        const inactive = (await engine.listVolumes(labels)).filter((name) => name !== volume && name.startsWith(`${names.volume}-`));
        await Promise.allSettled(inactive.map((name) => engine.removeVolume(name)));
        if (staged) {
          const source = revision ? await backups.archive(scope, revision) : [Buffer.from('{"end":true}\n')];
          await engine.createVolume(staged, labels);
          await engine.workspaceArchive(config.image, staged, signal, { restore: (async function* () { yield* source; })() });
        }
        // Admission and screen control are reserved. Keep the current runtime if its backup fails.
        if (current) await saveWorkspace(botId, ownerKey, volume, signal);
        signal.throwIfAborted();
      } catch (error) {
        if (error instanceof SupervisorError || error instanceof WorkspaceBackupError) throw error;
        throw new SupervisorError("backup_failed");
      }
      await stop(botId, { ownerKey, generation, fence: request.fence, graceful: true, activity: "owner" }, signal, true).catch((error) => {
        if (!(error instanceof SupervisorError && error.code === "not_found")) throw error;
      });
      if (staged && replacement) {
        try {
          signal.throwIfAborted();
          await backups.select(scope, replacement);
        } catch {
          // The previous volume remains selected if publication failed before the rename.
          throw new SupervisorError("unavailable");
        }
        published = true;
        if (current) await engine.removeVolume(volume).catch(() => {});
      }
      return { ok: true };
    } finally {
      closing.delete(key);
      if (staged && !published && await backups.selection(scope).catch(() => replacement) !== replacement) await engine.removeVolume(staged).catch(() => {});
    }
  };

  const list = async (): Promise<InventoryEntry[]> => {
    const found = await engine.listContainers(computerLabels);
    return found.flatMap((entry) => {
      const generation = Number(entry.labels[LABEL.generation]);
      const botId = entry.labels[LABEL.bot] ?? "";
      if (!Number.isInteger(generation) || generation < 1 || !/^[0-9a-f-]{36}$/.test(botId)) return [];
      const teamKey = entry.labels[LABEL.team];
      return [{ providerRef: entry.name, botId, ownerHash: entry.labels[LABEL.owner] ?? "", generation, state: entry.state, specHash: entry.labels[LABEL.spec] ?? "", ...(teamKey ? { teamKey } : {}) }];
    });
  };

  const listTeams = async () => {
    const [volumes, members] = await Promise.all([engine.listVolumes(teamLabels), list()]);
    return volumes.flatMap((volume) => {
      const key = volume.slice(teamVolumePrefix.length);
      if (!volume.startsWith(teamVolumePrefix) || !/^[0-9a-f]{64}$/.test(key)) return [];
      const runningBots = members.filter((member) => member.teamKey === key && member.state === "running").length;
      const state = runningBots > 0 ? "running" : teamBoots.has(key) ? "starting" : "stopped";
      return [{ key, state, runningBots } as const];
    });
  };

  return {
    ensure(botId, request, boot) {
      return serial(botId, () => guarded(() => {
        if (!request.teamKey) {
          const start = () => ensure(botId, request, boot === undefined ? "lazy" : boot.desktop ? "now" : "off");
          return request.personalProviderHome && options.homes ? options.homes.serialize(request.personalProviderHome, start) : start();
        }
        if (request.teamShared !== true) throw new SupervisorError("provider_private_only");
        return withTeam(`${request.ownerKey}:${botId}`, request.teamKey, true, (team) => ensure(botId, request, "lazy", team));
      }));
    },
    stop(botId, request) {
      const key = `${request.ownerKey}:${botId}`;
      const stopKey = `${key}:${request.generation}`;
      const abort = new AbortController();
      const pending = gracefulStops.get(stopKey) ?? new Set<AbortController>();
      if (request.revoke) {
        for (const controller of pending) controller.abort();
      } else if (request.graceful) {
        pending.add(abort);
        gracefulStops.set(stopKey, pending);
      }
      return serial(botId, () => guarded(async () => {
        try {
          if ((revokedGenerations.get(key) ?? 0) >= request.generation) abort.abort();
          await stop(botId, request, abort.signal);
        } finally {
          pending.delete(abort);
          if (pending.size === 0 && gracefulStops.get(stopKey) === pending) gracefulStops.delete(stopKey);
        }
      }));
    },
    isClosing: (botId, generation, ownerKey) => closing.get(`${ownerKey}:${botId}`) === generation,
    workspace(botId, request, signal) {
      if (["revisions", "list", "preview"].includes(request.operation.action)) return serial(botId, () => guarded(() => workspace(botId, request, signal)));
      const stopKey = `${request.ownerKey}:${botId}:${request.generation}`;
      const abort = new AbortController();
      const pending = gracefulStops.get(stopKey) ?? new Set<AbortController>();
      pending.add(abort);
      gracefulStops.set(stopKey, pending);
      return serial(botId, () => guarded(async () => {
        try {
          return await workspace(botId, request, AbortSignal.any([abort.signal, signal]));
        } finally {
          pending.delete(abort);
          if (pending.size === 0) gracefulStops.delete(stopKey);
        }
      }));
    },
    job: (botId, request, signal) => serial(botId, () => guarded(async () => {
      const { generation, fence, ownerKey, authority, jobId, action } = request;
      if (authority.botId !== botId || computerOwnerKey(config.deployment, authority.userId, botId) !== ownerKey ||
          authority.generation !== generation || authority.fence !== fence ||
          authority.expiresAt <= Date.now() || !jobId.startsWith(`${generation}.`) ||
          generation <= (revokedGenerations.get(`${ownerKey}:${botId}`) ?? 0)) throw new SupervisorError("not_found");
      await checkMaintenanceFence(botId, request);
      const names = await existingNames(botId, ownerKey);
      const runtime = await owned(names.container, ownerKey, botId, "computer");
      if (!runtime?.running || Number(runtime.labels[LABEL.generation]) !== generation) throw new SupervisorError("not_found");
      advanceFence(request, botId, runtime.labels);
      return runtimeRequest(botId, ownerKey, runtime, `/jobs/${action}`, signal, (token) => ({
        jobId, authority, signature: createHmac("sha256", token).update(authorityPayload(authority)).digest("hex"),
      }));
    })),
    list: () => guarded(list),
    listTeams: () => guarded(listTeams),
  };
}

/** The remove budget stays bounded even if the Docker exec stops responding. */
async function waitForBrowserClose(signal: AbortSignal, run: () => Promise<boolean>): Promise<boolean> {
  if (signal.aborted) return false;
  let onAbort: () => void = () => {};
  const aborted = new Promise<false>((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([aborted, run()]).catch(() => false);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Polls computer readiness, including managed desktop readiness when requested. */
async function waitReady(request: typeof fetch, host: string, port: number, signal: AbortSignal, team: boolean, requireDesktop: boolean): Promise<false | ComputerHealth> {
  while (!signal.aborted) {
    try {
      const response = await request(`http://${host}:${port}/health`, { signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]) });
      const parsed = ComputerHealthSchema.safeParse(await response.json());
      if (response.ok && parsed.success) {
        const { ready, guard, proxy, workspace, desktop, teamWorkspace, teamIsolation } = parsed.data;
        if (ready && guard && proxy && workspace && (!requireDesktop || desktop) && (!team || (teamWorkspace && teamIsolation))) return parsed.data;
      }
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

/** Polls a TCP connect to host:port until it is accepted, or `signal` ends. */
export async function waitListening(host: string, port: number, signal: AbortSignal): Promise<boolean> {
  while (!signal.aborted) {
    const accepted = await new Promise<boolean>((resolve) => {
      const socket = connect({ host, port, timeout: 1_000 });
      const done = (result: boolean) => {
        socket.destroy();
        resolve(result);
      };
      socket.once("connect", () => done(true));
      socket.once("timeout", () => done(false));
      socket.once("error", () => done(false));
    });
    if (accepted) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}
