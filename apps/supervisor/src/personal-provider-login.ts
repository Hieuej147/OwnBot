import type Docker from "dockerode";
import type { Duplex } from "node:stream";
import {
  PERSONAL_PROVIDER_LOGIN_TTL_MS, type PersonalProviderExecutorCommand, type PersonalProviderExecutorResult, type PersonalProviderHome,
} from "../../../packages/contracts/src/personal-providers.ts";
import { type ProviderModels, type ProviderUsageReport, type ProviderUsageWindow } from "../../../packages/contracts/src/provider-settings.ts";
import { PERSONAL_SIGN_IN_PROVIDERS, reportsProviderUsage, type ProviderId } from "../../../packages/contracts/src/providers.ts";
import { AGENT_NAMED_KEY, parseNamedAgentKey, SANDBOX_EGRESS_PROXY_PORT, SANDBOX_EGRESS_PROXY_URL } from "../../../packages/contracts/src/sandbox.ts";
import { waitListening } from "./computers.ts";
import type { DockerEngine } from "./engine.ts";
import { providerLoginCommand } from "./provider-docker.ts";
import { PERSONAL_HOME_LABEL, type ProviderHomeStore } from "./provider-home-store.ts";
import { PROVIDER_HOME, PROVIDER_RUNTIME, providerVolumeLabels, providerVolumeNames, type ProviderRelease } from "./provider-lock.ts";
import type { ProviderRuntimeCatalog } from "./provider-runtime-catalog.ts";
import { loginPrompt, ProviderRefusal, terminalText } from "./providers.ts";
import { labelsMatch, ownerLabels, proxySpec, resourceNames, runtimeProfile, type SupervisorConfig } from "./spec.ts";

type Flow = Exclude<PersonalProviderExecutorCommand, { action: "remove" }>;
type Attempt = { home: PersonalProviderHome; provider: ProviderId; flowId: string; expiresAt: number;
  release: ProviderRelease; volume: string;
  result: PersonalProviderExecutorResult; stop: () => Promise<void>; stream?: Duplex; timer?: NodeJS.Timeout; answered?: boolean; confirmed?: boolean };

const publicChallengeFields = new Set([
  "access_type", "audience", "challenge", "client_id", "code_challenge", "code_challenge_method",
  "mode", "nonce", "prompt", "redirectTarget", "redirect_uri", "response_mode", "response_type",
  "scope", "state", "uuid",
]);

export function personalLoginPrompt(release: ProviderRelease, output: string) {
  const challenge = loginPrompt(release, output);
  if (!challenge || challenge.url.length > 2048) return undefined;
  // Claude and Codex have stricter provider-specific parsing in loginPrompt.
  if (release.id === "claude" || release.id === "codex") return challenge;
  const { searchParams } = new URL(challenge.url);
  if ([...searchParams].every(([name, value]) => publicChallengeFields.has(name) ||
      (challenge.kind === "device" && (name === "code" || name === "user_code") &&
        /^[A-Za-z0-9-]{3,32}$/.test(value)))) return challenge;
}

export function createPersonalProviderLogin({ config, homes, engine, runtime, docker, listModels, verifyReady, saveKey, now = Date.now }: {
  config: SupervisorConfig;
  homes: ProviderHomeStore;
  engine: DockerEngine;
  runtime: ProviderRuntimeCatalog;
  docker: Docker;
  listModels: (release: ProviderRelease, home: PersonalProviderHome) => Promise<ProviderModels>;
  verifyReady: (release: ProviderRelease, volume: string) => Promise<boolean>;
  saveKey: (release: ProviderRelease, volume: string, key: string) => Promise<void>;
  now?: () => number;
}) {
  const usage = new Map<string, { provider: ProviderId; home: PersonalProviderHome; windows: Map<ProviderUsageWindow["kind"], ProviderUsageWindow> }>();
  const usageLifetime = 15 * 60_000;
  const currentWindows = (windows: Iterable<ProviderUsageWindow>) => [...windows].filter((window) =>
    now() < (window.resetsAt === undefined ? window.observedAt + usageLifetime : window.resetsAt * 1000));
  const sameHome = (a: PersonalProviderHome, b: PersonalProviderHome) =>
    a.homeRef === b.homeRef && a.userId === b.userId && a.generation === b.generation;
  const attempts = new Map<string, Attempt>();
  const supportedRelease = (id: ProviderId) => PERSONAL_SIGN_IN_PROVIDERS.includes(id) ? runtime.resolveInstalled(id) : undefined;
  let catalog: { expiresAt: number; providers: Promise<ProviderId[]> } | undefined;
  const models = new Map<string, { version: string; home: PersonalProviderHome; expiresAt: number; value: ProviderModels }>();

  function resources(provider: ProviderId, flowId: string, home: PersonalProviderHome) {
    const names = resourceNames(config, flowId);
    const labels = { "ownbot.deployment": config.deployment, [PERSONAL_HOME_LABEL]: home.homeRef, "ownbot.provider": provider };
    const stop = async () => {
      const container = await engine.inspectContainer(names.container);
      if (container && labelsMatch(container.labels, labels)) await engine.removeContainer(names.container);
      const proxy = await engine.inspectContainer(names.proxy);
      if (proxy && labelsMatch(proxy.labels, labels)) await engine.removeContainer(names.proxy);
      for (const name of [names.network, names.outbound]) {
        const network = await engine.inspectNetwork(name);
        if (network && labelsMatch(network.labels, labels)) await engine.removeNetwork(name);
      }
    };
    return { names, labels, stop };
  }

  async function launch(attempt: Attempt, login: string[]) {
    const { home, flowId, expiresAt, provider, release, volume } = attempt;
    const { names, labels } = resources(provider, flowId, home);
    const runtimeVolume = providerVolumeNames(config.deployment, release).runtime;
    const installed = await engine.inspectVolume(runtimeVolume);
    if (!installed || !labelsMatch(installed.labels, providerVolumeLabels(config.deployment, provider, "runtime"))) {
      throw new ProviderRefusal("unavailable");
    }
    await engine.createNetwork(names.network, { ...ownerLabels(config, home.homeRef, flowId, "network"), ...labels },
      { internal: true, bridgeName: names.internalBridge });
    await engine.createNetwork(names.outbound, { ...ownerLabels(config, home.homeRef, flowId, "outbound"), ...labels },
      { internal: false, bridgeName: names.outboundBridge });
    const proxy = proxySpec(config, home.homeRef, flowId, home.generation, { revision: 1, hosts: [...release.hosts] }, names);
    Object.assign(proxy.body.Labels, labels);
    await engine.createContainer(proxy);
    await engine.connectNetwork(names.outbound, names.proxy);
    await engine.startContainer(names.proxy);
    const profile = runtimeProfile(config.runtime);
    const address = (await engine.inspectContainer(names.proxy))?.networks[names.network];
    if (!address || !await waitListening(address, SANDBOX_EGRESS_PROXY_PORT, AbortSignal.timeout(5_000)) || now() >= expiresAt) {
      throw new ProviderRefusal("unavailable");
    }
    const container = await docker.createContainer({
      name: names.container, Image: config.image, User: "1000:1000", WorkingDir: "/opt/ownbot",
      Entrypoint: ["/usr/bin/timeout", "--kill-after=2s", `${Math.ceil((expiresAt - now()) / 1000)}s`],
      Cmd: login, OpenStdin: true, Tty: true,
      Env: [`HOME=${PROVIDER_HOME}`, ...release.home, "BROWSER=true", ...(release.loginEnv ?? []),
        ...["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"].map((key) => `${key}=${SANDBOX_EGRESS_PROXY_URL}`),
        "NO_PROXY=", "no_proxy="],
      Labels: labels,
      HostConfig: {
        Runtime: profile.runtime, NetworkMode: names.network, ExtraHosts: profile.computerHosts(address),
        ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: [...profile.securityOpt], Init: true,
        PidsLimit: 64, Memory: 2 * 1024 ** 3, MemorySwap: 2 * 1024 ** 3, NanoCpus: 2_000_000_000,
        Tmpfs: { "/tmp": "rw,nosuid,nodev,size=128m" }, LogConfig: { Type: "none", Config: {} },
        Mounts: [
          { Type: "volume", Source: runtimeVolume, Target: PROVIDER_RUNTIME, ReadOnly: true },
          { Type: "volume", Source: volume, Target: PROVIDER_HOME },
        ],
      },
    });
    const stream = await container.attach({ stream: true, stdin: true, stdout: true, stderr: true, hijack: true }) as Duplex;
    attempt.stream = stream;
    stream.on("error", () => stream.destroy());
    await container.start();
    const inspect = async () => {
      let size = 0;
      let tail = "";
      const decoder = new TextDecoder();
      for await (const chunk of stream) {
        size += chunk.byteLength;
        if (size > 128 * 1024) throw new ProviderRefusal("failed");
        tail = (tail + decoder.decode(chunk, { stream: true })).slice(-8192);
        const output = terminalText(tail);
        const end = output.lastIndexOf("\n");
        if (end >= 0 && !attempt.answered && !attempt.result.challenge) {
          const challenge = personalLoginPrompt(release, output.slice(0, end + 1));
          if (challenge) attempt.result = { state: "connecting", challenge };
        }
      }
    };
    void Promise.all([container.wait(), inspect()]).then(([exit]) => homes.serialize(home, async () => {
      if (attempts.get(home.homeRef) !== attempt) return;
      attempt.result = { state: "connecting" };
      await attempt.stop();
      const ready = exit.StatusCode === 0 && now() < expiresAt && await verifyReady(release, volume);
      attempt.result = { state: ready && now() < expiresAt ? "ready" : "failed" };
    })).catch(() => homes.serialize(home, async () => {
      if (attempts.get(home.homeRef) !== attempt) return;
      attempt.result = { state: "failed" };
      await attempt.stop();
    })).catch(() => {});

  }

  const matches = (attempt: Attempt, provider: ProviderId, command: Flow) =>
    attempt.provider === provider && attempt.flowId === command.flowId && attempt.expiresAt === command.expiresAt &&
    attempt.home.userId === command.home.userId && attempt.home.generation === command.home.generation;

  return {
    async available() {
      if (catalog && catalog.expiresAt > now()) return catalog.providers;
      const providers = Promise.all(PERSONAL_SIGN_IN_PROVIDERS.map(supportedRelease)).then((releases) =>
        PERSONAL_SIGN_IN_PROVIDERS.filter((_, i) => {
          const release = releases[i];
          return release && Boolean(providerLoginCommand(release) || release.key);
        }));
      catalog = { expiresAt: now() + 30_000, providers };
      return providers;
    },
    async models(provider: ProviderId, home: PersonalProviderHome) {
      const release = await supportedRelease(provider);
      if (!release || !await homes.resolve(provider, home)) throw new ProviderRefusal("not_found");
      const cached = models.get(home.homeRef);
      if (cached && sameHome(cached.home, home) && cached.version === release.version && cached.expiresAt > now()) return cached.value;
      const value = await listModels(release, home);
      models.set(home.homeRef, { version: release.version, home, expiresAt: now() + 60_000, value });
      return value;
    },
    async recordUsage(provider: ProviderId, home: PersonalProviderHome, { sessionStartedAt, windows }: ProviderUsageReport) {
      if (!reportsProviderUsage(provider) || sessionStartedAt > now()) return;
      await homes.serialize(home, async () => {
        if (!await homes.resolve(provider, home)) return;
        const entry = usage.get(home.homeRef) ?? { provider, home, windows: new Map() };
        if (entry.provider !== provider || !sameHome(entry.home, home)) return;
        for (const window of currentWindows(windows)) {
          if (window.observedAt < sessionStartedAt || window.observedAt > now()) continue;
          const current = entry.windows.get(window.kind);
          if (!current || current.observedAt <= window.observedAt) entry.windows.set(window.kind, window);
        }
        if (entry.windows.size) usage.set(home.homeRef, entry);
      });
    },
    usage(provider: ProviderId, home: PersonalProviderHome) {
      const entry = usage.get(home.homeRef);
      return entry?.provider === provider && sameHome(entry.home, home) ? currentWindows(entry.windows.values()) : [];
    },
    reap() {
      for (const [ref, entry] of models) {
        if (entry.expiresAt <= now()) models.delete(ref);
      }
      for (const [ref, entry] of usage) {
        if (currentWindows(entry.windows.values()).length === 0) usage.delete(ref);
      }
    },
    async execute(provider: ProviderId, command: PersonalProviderExecutorCommand): Promise<PersonalProviderExecutorResult> {
      const { home } = command;
      return homes.serialize(home, async () => {
        const active = attempts.get(home.homeRef);
        if (command.action === "remove") {
          await homes.resolve(provider, home);
          if (active) {
            if (active.provider !== provider || active.home.userId !== home.userId || active.home.generation !== home.generation) throw new ProviderRefusal("not_found");
            await active.stop();
            clearTimeout(active.timer);
            attempts.delete(home.homeRef);
          } else if (command.flowId) {
            await resources(provider, command.flowId, home).stop();
          }
          await homes.remove(provider, home);
          usage.delete(home.homeRef);
          models.delete(home.homeRef);
          return { state: "failed" };
        }
        if (now() >= command.expiresAt || command.expiresAt - now() > PERSONAL_PROVIDER_LOGIN_TTL_MS) return { state: "failed" };
        if (active && !matches(active, provider, command)) throw new ProviderRefusal("not_found");
        if (command.action === "start" && !active) {
          const release = await supportedRelease(provider);
          if (!release) return { state: "failed" };
          const login = providerLoginCommand(release);
          if (!login && !release.key) return { state: "failed" };
          const volume = await homes.resolve(provider, home, true);
          if (!volume) throw new ProviderRefusal("unavailable");
          const { stop } = resources(provider, command.flowId, home);
          const attempt: Attempt = { provider, home, release, volume, flowId: command.flowId, expiresAt: command.expiresAt,
            result: { state: "connecting" }, stop: async () => { attempt.stream?.destroy(); await stop(); } };
          attempts.set(home.homeRef, attempt);
          attempt.timer = setTimeout(() => {
            void homes.serialize(home, async () => {
              if (attempts.get(home.homeRef) !== attempt) return;
              await attempt.stop();
              attempts.delete(home.homeRef);
              // A provider login may finish after the browser left. Preserve only homes the API accepted.
              if (!attempt.confirmed) await homes.remove(provider, home);
            }).catch(() => {});
          }, Math.max(0, command.expiresAt - now()));
          attempt.timer.unref();
          try {
            if (login) await launch(attempt, login);
            else attempt.result = { state: "connecting", challenge: { kind: "key", named: release.key === AGENT_NAMED_KEY } };
          } catch {
            attempt.result = { state: "failed" };
            await attempt.stop().catch(() => {});
          }
          return attempt.result;
        }
        if (!active) {
          await resources(provider, command.flowId, home).stop();
          return { state: "failed" };
        }
        if (command.action === "confirm") {
          if (active.result.state !== "ready") return { state: "failed" };
          active.confirmed = true;
          return { state: "ready" };
        }
        if (command.action === "answer") {
          const challenge = active.result.challenge;
          if (!active.stream || active.answered || challenge?.kind !== "url" || !challenge.acceptsCode) throw new ProviderRefusal("conflict");
          active.answered = true;
          active.result = { state: "connecting" };
          await new Promise<void>((resolve, reject) => active.stream!.write(`${command.code}\r`, (error) =>
            error ? reject(new ProviderRefusal("failed")) : resolve()));
        }
        if (command.action === "save_key") {
          const { release, volume } = active;
          if (active.result.challenge?.kind !== "key" || !release.key || active.answered) throw new ProviderRefusal("conflict");
          active.answered = true;
          active.result = { state: "failed" };
          if (release.key !== AGENT_NAMED_KEY || parseNamedAgentKey(command.key)) {
            await saveKey(release, volume, command.key);
            if (now() < active.expiresAt) active.result = { state: "ready" };
          }
        }
        return active.result;
      });
    },
  };
}

export type PersonalProviderLogin = ReturnType<typeof createPersonalProviderLogin>;
