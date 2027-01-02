import { PERSONAL_HOME_LABEL } from "./provider-home-store.ts";
import { createHash, createHmac } from "node:crypto";
import { type EgressPolicy, type SandboxProfile, SANDBOX_EGRESS_PROXY_HOST, SANDBOX_EGRESS_PROXY_PORT, SANDBOX_EGRESS_PROXY_URL, TEAM_CLI_LOGIN, TEAM_COMPUTER_BOTS, TEAM_COMPUTER_SHARED } from "../../../packages/contracts/src/sandbox.ts";
import { PROVIDER_HOME, PROVIDER_RUNTIME, TEAM_LOGIN_SUBPATH, type ProviderRelease, providerVolumeNames, supportsTeamLogin } from "./provider-lock.ts";
import { planProviderConfigMounts } from "./provider-config.ts";
import { readOnlyMount, type ReadOnlyMount, type ReadOnlyVolumePlan } from "./read-only-volumes.ts";

/**
 * Names, labels, tokens and the container spec of a bot's computer. Pure: the
 * supervisor derives everything from validated ids and its own configuration, never from a
 * request (no Docker option, image, mount, env or name comes from a caller).
 */

export type ComputerRuntime = "runc" | "runsc";

export interface SupervisorConfig {
  runtime?: ComputerRuntime;
  memberRuntime?: ComputerRuntime;
  shellIsolation?: "best-effort" | "required";
  idleMs?: number;
  sessionCapacity?: number;
  fileFreeSpaceReserveBytes?: number;
  /** Namespace of this deployment's resources: [a-z0-9-]{1,24}. */
  deployment: string;
  /** Pinned image reference (name@sha256:...): never pulled, never built here. */
  image: string;
  /** The egress proxy image (apps/egress-proxy), pinned the same way. */
  proxyImage: string;
  /** The operator's resolvers the proxies use (IPv4); empty: Docker's default. */
  egressDns: string[];
  /** HMAC key the per-generation computer tokens derive from; never leaves the supervisor. */
  masterKey: string;
  limits: ComputerLimits;
}

export interface ComputerLimits {
  memoryBytes: number;
  nanoCpus: number;
  pids: number;
}

/**
 * Defaults and ceilings of an operator override: never 0 or unlimited. Defaults
 * follow rakazo (computer-spec.ts): a desktop with Chromium and a CLI agent use thousands of threads.
 */
export const DEFAULT_LIMITS: ComputerLimits = { memoryBytes: 2 * 1024 ** 3, nanoCpus: 2_000_000_000, pids: 2048 };
export const LIMIT_CEILINGS: ComputerLimits = { memoryBytes: 8 * 1024 ** 3, nanoCpus: 8_000_000_000, pids: 4096 };

export const COMPUTER_PORT = 4100;
export const COMPUTER_UID = "1000:1000";
export const DESKTOP_UID = "1001:1001";

export const LABEL = {
  managed: "ownbot.managed",
  deployment: "ownbot.deployment",
  owner: "ownbot.owner",
  bot: "ownbot.bot",
  team: "ownbot.team",
  generation: "ownbot.generation",
  fence: "ownbot.fence",
  boot: "ownbot.boot",
  spec: "ownbot.spec",
  profile: "ownbot.profile",
  workspace: "ownbot.workspace",
  image: "ownbot.image",
  webAccess: "ownbot.web-access",
  memberWebUser: "ownbot.member-web-user",
  teamWorkspace: "ownbot.team-workspace",
  provider: "ownbot.provider",
  providerVersion: "ownbot.provider-version",
  modelGateway: "ownbot.model-gateway",
  memberRuntime: "ownbot.member-runtime",
  kind: "ownbot.kind",
  /** A proxy's policy: its revision, and the hash of what it enforces. */
  egressRevision: "ownbot.egress-revision",
  egress: "ownbot.egress",
} as const;

export type ResourceKind = "computer" | "network" | "workspace" | "browser-profile" | "proxy" | "outbound" | "skills" | "provider-config" | "cli-state";

export interface TeamWorkspace {
  key: string;
  sharedVolume?: string;
}

const compactId = (botId: string): string => botId.replaceAll("-", "").toLowerCase();

/**
 * Docker names of a bot's resources: derived from its validated UUID and the deployment. Bridge names fit Linux's 15-byte limit and
 * encode the network role so the host firewall can match a family of bridges.
 */
export function resourceNames(config: Pick<SupervisorConfig, "deployment">, botId: string, ownerKey?: string) {
  const id = ownerKey
    ? createHash("sha256").update(`${botId}|${ownerKey}`).digest("hex").slice(0, 32)
    : compactId(botId);
  const bridge = createHash("sha256").update(`ownbot.bridge.v1|${config.deployment}|${id}`).digest();
  const computerBridge = bridge.toString("base64url").slice(0, 6);
  return {
    container: `ownbot-${config.deployment}-c-${id}`,
    network: `ownbot-${config.deployment}-n-${id}`,
    volume: `ownbot-${config.deployment}-w-${id}`,
    browserProfile: `ownbot-${config.deployment}-b-${id}`,
    cliState: `ownbot-${config.deployment}-cli-${id}`,
    proxy: `ownbot-${config.deployment}-p-${id}`,
    outbound: `ownbot-${config.deployment}-o-${id}`,
    internalBridge: `ownbot-ci${computerBridge}`,
    routedBridge: `ownbot-cr${computerBridge}`,
    outboundBridge: `obo${bridge.toString("hex").slice(0, 12)}`,
  };
}

/** The labels every resource of a bot carries; checked in full before it is used, adopted or removed. */
export function ownerLabels(config: Pick<SupervisorConfig, "deployment">, ownerKey: string, botId: string, kind: ResourceKind): Record<string, string> {
  return {
    [LABEL.managed]: "true",
    [LABEL.deployment]: config.deployment,
    [LABEL.owner]: ownerKey,
    [LABEL.bot]: botId.toLowerCase(),
    [LABEL.kind]: kind,
  };
}

/** Whether `labels` carry every one of `expected` exactly. */
export function labelsMatch(labels: Record<string, string> | undefined, expected: Record<string, string>): boolean {
  return labels !== undefined && Object.entries(expected).every(([key, value]) => labels[key] === value);
}

/** The 256-bit token of one computer generation: HMAC of the master key, never a global token. */
export function computerToken(config: Pick<SupervisorConfig, "masterKey" | "deployment">, ownerKey: string, botId: string, generation: number, boot?: string): string {
  const scope = `ownbot.computer.v1|${config.deployment}|${ownerKey}|${botId.toLowerCase()}|${generation}`;
  return createHmac("sha256", config.masterKey).update(boot ? `${scope}|${boot}` : scope).digest("hex");
}

export const cliStateVolume = (names: ReturnType<typeof resourceNames>, provider: string) => `${names.cliState}-${provider}`;

/** The container create options of a computer (a Docker Engine API ContainerCreate body). */
export interface ComputerSpec {
  name: string;
  body: {
    Image: string;
    User: string;
    Env: string[];
    OpenStdin: true;
    StdinOnce: true;
    AttachStdin: true;
    Tty: false;
    Labels: Record<string, string>;
    ExposedPorts: Record<string, Record<string, never>>;
    HostConfig: {
      Runtime: ComputerRuntime;
      NetworkMode: string;
      Dns?: string[];
      ExtraHosts?: string[];
      Mounts: Array<{ Type: "volume"; Source: string; Target: string; ReadOnly: boolean; VolumeOptions?: { NoCopy: true } } | ReadOnlyMount>;
      ReadonlyRootfs: true;
      CapDrop: ["ALL"];
      CapAdd: [];
      SecurityOpt: string[];
      Privileged: false;
      Init: true;
      Tmpfs: Record<string, string>;
      ShmSize: number;
      Memory: number;
      MemorySwap: number;
      NanoCpus: number;
      PidsLimit: number;
      LogConfig: { Type: "json-file"; Config: { "max-size": string; "max-file": string } };
      RestartPolicy: { Name: "no" };
      PortBindings: Record<string, never>;
      PublishAllPorts: false;
      IpcMode: "private";
      PidMode: "";
      UsernsMode: "";
      Devices: [];
    };
  };
}

interface ComputerSpecInput {
  ownerKey: string;
  botId: string;
  generation: number;
  profile?: SandboxProfile;
  release?: ProviderRelease;
  personalHome?: { volume: string; ref: string };
  webAccess?: boolean;
  skillMounts?: readonly ReadOnlyMount[];
  names?: ReturnType<typeof resourceNames>;
  team?: TeamWorkspace;
  desktop?: boolean;
  /** The egress proxy's address on the computer network. Required with runsc. */
  proxyAddress?: string;
  modelGateway?: boolean;
  memberComputer?: boolean;
}

/**
 * The computer of `botId` at `generation`: UID 1000, no capability, no new privileges, default
 * seccomp, read-only rootfs, scoped workspace and desktop volumes, noexec tmpfs, bounded memory/CPU/pids
 * and log, only its own bot network, nothing published, no host mount, device or namespace.
 * The token is the only secret it gets, on stdin (the API makes itself undumpable before reading it).
 */
export interface RuntimeProfile {
  /** Docker runtime of bot computers. Egress proxies and probes always use runc. */
  readonly runtime: ComputerRuntime;
  /** Security options of a bot computer. */
  readonly securityOpt: readonly string[];
  /** Whether Docker must list the runtime before the supervisor starts. */
  readonly mustBeRegistered: boolean;
  /** Fields the spec hash adds for this runtime. The original hash already represents runc. */
  readonly specHashFields: { readonly runtime?: ComputerRuntime };
  /** Hosts entries of a computer, given the address of its bot's proxy. */
  computerHosts(proxyAddress: string | undefined): string[] | undefined;
  /** Settings of a bot's proxy on the bot's network. */
  proxyEndpoint(proxyName: string): { MacAddress?: string };
}

const RUNTIME_PROFILES: Readonly<Record<ComputerRuntime, RuntimeProfile>> = {
  runc: {
    runtime: "runc",
    securityOpt: ["no-new-privileges:true"],
    mustBeRegistered: false,
    specHashFields: {},
    computerHosts: () => undefined,
    proxyEndpoint: () => ({}),
  },
  runsc: {
    runtime: "runsc",
    // gVisor applies a container's seccomp profile inside its own kernel, so the profile does not guard the
    // host. Docker's default profile there blocks the user namespaces the shell jail needs where Landlock is
    // missing, and gVisor has no Landlock. The host stays behind gVisor's own syscall filter.
    securityOpt: ["no-new-privileges:true", "seccomp=unconfined"],
    mustBeRegistered: true,
    specHashFields: { runtime: "runsc" },
    // gVisor's network stack cannot reach Docker's embedded DNS on a user-defined network, so the
    // proxy name comes from /etc/hosts. A new proxy address replaces the computer through the hash.
    computerHosts: (proxyAddress) => {
      if (!proxyAddress) throw new Error("A runsc computer needs its proxy address");
      return [`${SANDBOX_EGRESS_PROXY_HOST}:${proxyAddress}`];
    },
    proxyEndpoint: (proxyName) => ({ MacAddress: proxyMacAddress(proxyName) }),
  },
};

/** Everything that differs between runtimes of bot computers, selected from the configured runtime. */
export function runtimeProfile(runtime: ComputerRuntime = "runc"): RuntimeProfile {
  return RUNTIME_PROFILES[runtime];
}

export function computerSpec(config: SupervisorConfig, input: ComputerSpecInput): ComputerSpec & { specHash: string; providerConfig?: ReadOnlyVolumePlan; credentialMount?: ReadOnlyMount } {
  const { ownerKey, botId, generation, profile = "tool", release, webAccess = false,
    personalHome, skillMounts = [], names = resourceNames(config, botId), team, desktop = true, proxyAddress, modelGateway = false, memberComputer = false } = input;
  const runtime = runtimeProfile(memberComputer ? config.memberRuntime ?? "runsc" : config.runtime);
  const memory = profile === "agent" ? Math.max(config.limits.memoryBytes, 2 * 1024 ** 3) : config.limits.memoryBytes;
  const mounts: ComputerSpec["body"]["HostConfig"]["Mounts"] = [
    { Type: "volume", Source: names.volume, Target: "/workspace", ReadOnly: false },
    { Type: "volume", Source: names.browserProfile, Target: "/var/lib/ownbot-desktop", ReadOnly: false },
  ];
  if (team) mounts.push({ Type: "volume", Source: names.volume, Target: `${TEAM_COMPUTER_BOTS}/${botId.toLowerCase()}`, ReadOnly: false, VolumeOptions: { NoCopy: true } });
  if (team?.sharedVolume) mounts.push({ Type: "volume", Source: team.sharedVolume, Target: TEAM_COMPUTER_SHARED, ReadOnly: false });
  let credentialMount: ReadOnlyMount | undefined;
  if (personalHome && (team || !release)) throw new Error("Invalid personal provider mount");
  if (release) {
    const volumes = providerVolumeNames(config.deployment, release);
    if (team && !modelGateway && !supportsTeamLogin(release)) throw new Error("Provider is Private-only");
    mounts.push(
      { Type: "volume", Source: volumes.runtime, Target: PROVIDER_RUNTIME, ReadOnly: true },
      { Type: "volume", Source: modelGateway ? cliStateVolume(names, release.id + "-gateway") : team ? cliStateVolume(names, release.id) : personalHome?.volume ?? volumes.home, Target: PROVIDER_HOME, ReadOnly: false },
    );
    if (team && !modelGateway) {
      credentialMount = readOnlyMount(volumes.home, TEAM_CLI_LOGIN, TEAM_LOGIN_SUBPATH);
      mounts.push(credentialMount);
    }
  }
  mounts.push(...skillMounts);
  const providerConfig = release && planProviderConfigMounts(config, ownerKey, botId, release);
  if (providerConfig) mounts.push(...providerConfig.mounts);
  const base = {
    Image: config.image,
    User: COMPUTER_UID,
    ExposedPorts: { [`${COMPUTER_PORT}/tcp`]: {} },
    HostConfig: {
      NetworkMode: names.network,
      ...(webAccess && config.egressDns.length > 0 ? { Dns: [...config.egressDns] } : {}),
      Mounts: mounts,
      ReadonlyRootfs: true as const,
      CapDrop: ["ALL"] as ["ALL"],
      CapAdd: [] as [],
      SecurityOpt: [...runtime.securityOpt],
      Privileged: false as const,
      // docker-init (tini) at PID 1 reaps orphans a command leaves (they would fill PidsLimit). It holds
      // no secret: the token comes on stdin (startContainer), never in an environment.
      Init: true as const,
      Tmpfs: {
        "/tmp": "rw,nosuid,nodev,noexec,size=256m,mode=1777",
        "/run": "rw,nosuid,nodev,noexec,size=16m",
        // Browser transfers stage here alongside the desktop's session files.
        "/opt/ownbot/desktop-run": "rw,nosuid,nodev,noexec,size=256m,uid=1001,gid=1001,mode=0711",
        // Sockets of servers the owner's Terminal starts (tmux). The shell jail hides this path.
        "/run/ownbot-terminal": "rw,nosuid,nodev,noexec,size=1m,uid=1000,gid=1000,mode=0700",
      },
      ShmSize: 256 * 1024 * 1024,
      Memory: memory,
      MemorySwap: memory,
      NanoCpus: profile === "agent" ? Math.max(config.limits.nanoCpus, 2_000_000_000) : config.limits.nanoCpus,
      PidsLimit: config.limits.pids,
      LogConfig: { Type: "json-file" as const, Config: { "max-size": "10m", "max-file": "3" } },
      RestartPolicy: { Name: "no" as const },
      PortBindings: {},
      PublishAllPorts: false as const,
      IpcMode: "private" as const,
      PidMode: "" as const,
      UsernsMode: "" as const,
      Devices: [] as [],
    },
  };
  // The hash covers the spec without the secret or the generation: a changed spec replaces the computer.
  const desktopEnv = [
    ...(desktop ? ["OWNBOT_MANAGED_DESKTOP=1"] : []),
    `HTTPS_PROXY=${SANDBOX_EGRESS_PROXY_URL}`, `HTTP_PROXY=${SANDBOX_EGRESS_PROXY_URL}`, "NO_PROXY=",
  ];
  const storageEnv = config.fileFreeSpaceReserveBytes === undefined ? [] : [`FILE_FREE_SPACE_RESERVE_BYTES=${config.fileFreeSpaceReserveBytes}`];
  const webEnv = webAccess ? ["OWNBOT_WEB_ACCESS=true"] : [];
  const signedInFile = team || modelGateway ? undefined : release?.signedInFile;
  const agentEnv = release && [`HOME=${PROVIDER_HOME}`, ...release.home];
  const sessionCapacity = config.sessionCapacity ?? 3;
  const shellIsolation = memberComputer || personalHome ? "required" : config.shellIsolation ?? "best-effort";
  const namespaceJail = memberComputer && runtime.runtime === "runsc";
  const extraHosts = runtime.computerHosts(proxyAddress);
  const specHash = createHash("sha256").update(JSON.stringify({
    ...base, profile, signedInFile, desktopEnv, webEnv, agentEnv, sessionCapacity,
    ...(storageEnv.length ? { storageEnv } : {}),
    ...runtime.specHashFields,
    ...(modelGateway ? { modelGateway } : {}),
    ...(memberComputer ? { memberComputer } : {}),
    ...(extraHosts ? { extraHosts } : {}),
    ...(shellIsolation === "best-effort" ? {} : { shellIsolation }),
  })).digest("hex");
  return {
    name: names.container,
    specHash,
    providerConfig,
    credentialMount,
    body: {
      ...base,
      HostConfig: { ...base.HostConfig, Runtime: runtime.runtime, ...(extraHosts ? { ExtraHosts: extraHosts } : {}) },
      Env: [
        `SANDBOX_MAX_SESSIONS=${sessionCapacity}`,
        `SANDBOX_SHELL_ISOLATION=${shellIsolation}`,
        ...(namespaceJail ? ["SANDBOX_SHELL_JAIL=namespace"] : []),
        ...storageEnv, ...webEnv, ...desktopEnv, ...(team ? ["OWNBOT_TEAM_COMPUTER=1"] : []),
        ...(team?.sharedVolume ? ["OWNBOT_TEAM_SHARED=1"] : []),
        `OWNBOT_BOT_ID=${botId.toLowerCase()}`, `OWNBOT_GENERATION=${generation}`, ...(profile === "agent" ? ["OWNBOT_SANDBOX_PROFILE=agent"] : []),
        // How the computer starts the provider CLI: no secret, the sign-in stays in the home volume.
        ...(release ? [
          `OWNBOT_AGENT_PROVIDER=${release.id}`, `OWNBOT_AGENT_ENTRY=${PROVIDER_RUNTIME}/${release.entry}`,
          `OWNBOT_AGENT_ENV=${JSON.stringify(agentEnv)}`,
          ...(modelGateway ? ["OWNBOT_AGENT_MODEL_GATEWAY=1"] : []),
          ...(release.key && !modelGateway ? [`OWNBOT_AGENT_KEY_ENV=${release.key}`] : []),
          ...(credentialMount ? ["OWNBOT_AGENT_TEAM_KEY=1"] : []),
          ...(signedInFile ? [`OWNBOT_AGENT_SIGNED_IN_FILE=${signedInFile}`] : []),
        ] : []),
      ],
      // The token is written once on stdin at start and closed: it is in no environ (/proc of any
      // process, docker inspect) and only in the memory of the API, undumpable before it reads it.
      OpenStdin: true as const,
      StdinOnce: true as const,
      AttachStdin: true as const,
      Tty: false as const,
      Labels: {
        ...ownerLabels(config, ownerKey, botId, "computer"), [LABEL.generation]: String(generation), [LABEL.spec]: specHash,
        [LABEL.profile]: profile, [LABEL.workspace]: names.volume, [LABEL.image]: config.image,
        [LABEL.webAccess]: String(webAccess),
        ...(release ? { [LABEL.provider]: release.id, [LABEL.providerVersion]: release.version } : {}),
        ...(personalHome ? { [PERSONAL_HOME_LABEL]: personalHome.ref } : {}),
        ...(modelGateway ? { [LABEL.modelGateway]: "true" } : {}),
        ...(memberComputer ? { [LABEL.memberRuntime]: runtime.runtime } : {}),
        ...(team ? { [LABEL.team]: team.key } : {}),
        ...(team?.sharedVolume ? { [LABEL.teamWorkspace]: team.sharedVolume } : {}),
      },
    },
  };
}

/** Any container this supervisor creates (a Docker Engine API ContainerCreate body with labels). */
export interface ContainerSpec {
  name: string;
  body: { Labels: Record<string, string>; [field: string]: unknown };
}

/** A proxy's limits: a small Go process; fixed, not operator-tunable. */
export const PROXY_LIMITS = { memoryBytes: 64 * 1024 * 1024, nanoCpus: 500_000_000, pids: 64 } as const;
export const PROXY_UID = "65534:65534";

type ProxyPolicy = EgressPolicy & { deniedHosts?: readonly string[] };

/** The hash of what a proxy enforces: a changed revision or host list replaces the proxy. */
export function egressPolicyHash(policy: ProxyPolicy): string {
  return createHash("sha256").update(JSON.stringify([
    "ownbot.egress.v1", policy.revision, policy.hosts, policy.mode ?? "allowlist",
    ...(policy.memberUserId ? [policy.memberUserId] : []),
    ...(policy.deniedHosts?.length ? [policy.deniedHosts] : []),
  ])).digest("hex");
}

/**
 * The egress proxy of `botId` at `generation`: the proxy image as 65534, no
 * capability, no new privileges, read-only rootfs, small limits, no mount, nothing published, no
 * forwarding between its interfaces. On the bot's network under the alias the computer
 * dials. The supervisor attaches an outbound network when policy allows it. Its only input
 * is the policy JSON rendered here from validated data (never raw configuration from a caller).
 */
export function proxySpec(config: SupervisorConfig, ownerKey: string, botId: string, generation: number, policy: ProxyPolicy, names = resourceNames(config, botId), memberRuntime?: ComputerRuntime): ContainerSpec & { policyHash: string } {
  const policyHash = egressPolicyHash(policy);
  return {
    name: names.proxy,
    policyHash,
    body: {
      Image: config.proxyImage,
      User: PROXY_UID,
      Env: [`OWNBOT_EGRESS_POLICY=${JSON.stringify({
        revision: policy.revision, hosts: policy.hosts,
        ...(policy.mode === "open" ? { mode: "open" } : {}),
        ...(policy.deniedHosts?.length ? { deniedHosts: policy.deniedHosts } : {}),
        ...(policy.memberUserId ? { recordVisits: true } : {}),
      })}`],
      ExposedPorts: { [`${SANDBOX_EGRESS_PROXY_PORT}/tcp`]: {} },
      Labels: {
        ...ownerLabels(config, ownerKey, botId, "proxy"),
        [LABEL.generation]: String(generation),
        [LABEL.egressRevision]: String(policy.revision),
        [LABEL.egress]: policyHash,
        ...(policy.memberUserId ? { [LABEL.memberWebUser]: policy.memberUserId, [LABEL.webAccess]: String(policy.mode === "open") } : {}),
        ...(memberRuntime ? { [LABEL.memberRuntime]: memberRuntime } : {}),
      },
      HostConfig: {
        Runtime: "runc",
        NetworkMode: names.network,
        ReadonlyRootfs: true,
        CapDrop: ["ALL"],
        CapAdd: [],
        SecurityOpt: ["no-new-privileges:true"],
        Privileged: false,
        Memory: PROXY_LIMITS.memoryBytes,
        MemorySwap: PROXY_LIMITS.memoryBytes,
        NanoCpus: PROXY_LIMITS.nanoCpus,
        PidsLimit: PROXY_LIMITS.pids,
        Sysctls: { "net.ipv4.ip_forward": "0" },
        ...(config.egressDns.length > 0 ? { Dns: [...config.egressDns] } : {}),
        LogConfig: { Type: "json-file", Config: policy.memberUserId
          ? { "max-size": "128k", "max-file": "2" }
          : { "max-size": "10m", "max-file": "3" } },
        RestartPolicy: { Name: "no" },
        PortBindings: {},
        PublishAllPorts: false,
        IpcMode: "private",
        Devices: [],
      },
      NetworkingConfig: { EndpointsConfig: { [names.network]: {
        Aliases: [SANDBOX_EGRESS_PROXY_HOST],
        ...runtimeProfile(memberRuntime ?? config.runtime).proxyEndpoint(names.proxy),
      } } },
    },
  };
}

/**
 * A replaced proxy gets the same address but, from Docker, a new random MAC. gVisor's network stack keeps
 * the old neighbor entry for about 30 seconds, so a runsc computer could not reach its new proxy. A fixed,
 * locally administered MAC per bot proxy keeps the entry valid. Each bot has its own internal network.
 */
function proxyMacAddress(proxyName: string): string {
  const bytes = createHash("sha256").update(proxyName).digest().subarray(0, 6);
  bytes[0] = (bytes[0]! & 0xfc) | 0x02;
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join(":");
}
