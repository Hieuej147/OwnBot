import {
  OwnerSubscriptionProviderSchema,
  ProviderIdSchema,
  reportsProviderUsage,
  type ProviderCommand,
  type ProviderModels,
  type ProviderSetting,
  type ProviderUsageReport,
  type ProviderUsageWindow,
} from "../../../packages/contracts/src/index.ts";
import { AGENT_NAMED_KEY, parseNamedAgentKey } from "../../../packages/contracts/src/sandbox.ts";
import type { ProviderRelease as Release } from "./provider-lock.ts";
import { createProviderModelCache } from "./provider-model-cache.ts";
import { createProviderRuntimeCatalog, type ProviderRuntimeCatalog } from "./provider-runtime-catalog.ts";
import type { InstallStage } from "./provider-update-state.ts";
import { blockedVersion } from "./provider-update-checks.ts";

type Login = NonNullable<ProviderSetting["login"]>;
const USAGE_WITHOUT_RESET_MS = 15 * 60_000;

function acceptsHostKey(release: Release) {
  // Kimi ACP still requires a sign-in file outside the gateway profile.
  return Boolean(release.key) || (release.id === "kimi" && process.env.MODEL_GATEWAY_ENABLED === "true");
}

export interface ProviderLoginProcess {
  output: AsyncIterable<Uint8Array>;
  completed: Promise<number>;
  write(code: string): Promise<void>;
  stop(): Promise<void>;
}

export interface ProviderStorage {
  installed(release: Release): Promise<boolean>;
  ready(release: Release): Promise<boolean>;
  install(release: Release, stage?: (value: InstallStage) => void, probe?: boolean): Promise<void>;
  connect(release: Release): Promise<ProviderLoginProcess>;
  models(release: Release, offline?: boolean): Promise<ProviderModels>;
  disconnect(release: Release): Promise<void>;
  setKey(release: Release, key: string): Promise<void>;
}

export class ProviderRefusal extends Error {
  constructor(readonly code: "not_found" | "conflict" | "unavailable" | "failed") {
    super(code);
  }
}

const LoginOrigins: Partial<Record<Release["id"], ReadonlySet<string>>> = {
  claude: new Set(["https://claude.ai", "https://claude.com", "https://platform.claude.com", "https://console.anthropic.com"]),
  codex: new Set(["https://auth.openai.com"]),
};
const AUTHORIZE_FIELDS = new Set(["code", "client_id", "response_type", "redirect_uri", "scope", "code_challenge", "code_challenge_method", "state"]);
const CLAUDE_SHORT_AUTHORIZE_ORIGINS = new Set(["https://claude.ai", "https://claude.com"]);

/** A host the provider's computer may reach, or a subdomain of one. */
const ofProvider = (release: Release, host: string) => release.hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
const CODE = "[A-Za-z0-9]{3,12}(?:-[A-Za-z0-9]{3,12})*";
const DEVICE_CODE = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/;
const URLS = /https:\/\/[^\s<>"'\x00-\x1f]+/g;

/** Terminal output as text: colours and cursor moves removed, a hyperlink as its visible text, CR as a line break. */
export function terminalText(output: string): string {
  return output
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, " ")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n?/g, "\n");
}

/** An https page on one of the provider's hosts, without credentials, a port or a fragment. */
function providerPage(release: Release, candidate: string): string | undefined {
  const url = URL.parse(candidate);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash || url.port || !ofProvider(release, url.hostname)) return undefined;
  return url.href;
}

/** Kimi's `login --json` event: {"type":"verification_url","data":{"verification_url":…,"user_code":…}}. */
function deviceEvent(release: Release, lines: readonly string[]): Login | undefined {
  for (const line of lines) {
    if (!line.trimStart().startsWith("{")) continue;
    let event: unknown;
    try { event = JSON.parse(line); } catch { continue; }
    const data = (event as { type?: unknown; data?: { verification_url?: unknown; user_code?: unknown } } | null);
    if (data?.type !== "verification_url") continue;
    const url = typeof data.data?.verification_url === "string" ? providerPage(release, data.data.verification_url) : undefined;
    const code = data.data?.user_code;
    if (url && typeof code === "string" && new RegExp(`^${CODE}$`).test(code)) return { kind: "device", url, code };
  }
  return undefined;
}

/**
 * The code a device sign-in asks the user to confirm: the line after "Confirm this code" (Grok), an
 * "enter (this) code: CODE" line (Cline, Hermes), OwnBot's own "Device code: CODE" line, else a
 * dashed code anywhere (Codex, GitHub Copilot).
 */
function deviceCode(lines: readonly string[], text: string): string | undefined {
  const confirm = lines.findIndex((line) => /confirm this code/i.test(line));
  const afterConfirm = confirm < 0 ? undefined : lines.slice(confirm + 1).map((line) => line.trim()).find(Boolean);
  if (afterConfirm && new RegExp(`^${CODE}$`).test(afterConfirm)) return afterConfirm;
  return text.match(new RegExp(`^Device code: (${CODE})$`, "m"))?.[1]
    ?? text.match(new RegExp(`enter (?:this )?code(?:[^:\n]*:)?[ \t]*(${CODE})[ \t]*$`, "im"))?.[1]
    ?? text.match(DEVICE_CODE)?.[0];
}

/**
 * The sign-in of a CLI without a rule of its own, from its complete output lines.
 * The page is on one of the provider's hosts (the one after "Open:" first: Hermes prints its portal
 * before the device page). A device sign-in waits for its code; CLI paste flows and ACP sign-ins
 * accept a code or callback URL from the browser.
 */
function genericLoginPrompt(release: Release, text: string): Login | undefined {
  const lines = text.split("\n");
  const device = release.loginFlow === "device" || release.mspSignIn;
  if (device) {
    const event = deviceEvent(release, lines);
    if (event) return event;
  }
  const opened = text.match(/\bopen:[ \t]*(https:\/\/[^\s<>"']+)/i)?.[1];
  const url = [...(opened ? [opened] : []), ...[...text.matchAll(URLS)].map(([match]) => match)]
    .map((candidate) => providerPage(release, candidate)).find(Boolean);
  if (!url) return undefined;
  if (release.acpSignIn || release.loginFlow === "paste") return { kind: "url", url, acceptsCode: true };
  if (release.loginFlow === "link") return { kind: "url", url, acceptsCode: false };
  const code = deviceCode(lines, text);
  if (code) return { kind: "device", url, code };
  return device ? undefined : { kind: "url", url, acceptsCode: false };
}

export function loginPrompt(release: Release, text: string): Login | undefined {
  const origins = LoginOrigins[release.id];
  if (!origins) return genericLoginPrompt(release, text);
  for (const match of text.matchAll(/https:\/\/[^\s<>"'\x1b\x00-\x1f]+/g)) {
    const url = URL.parse(match[0]);
    if (!url || url.username || url.password || !origins.has(url.origin)) continue;
    if (release.id === "codex") {
      const code = text.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/)?.[0];
      if (url.pathname === "/codex/device" && !url.search && !url.hash && code) return { kind: "device", url: url.href, code };
      continue;
    }
    // Check the printed URL before normalization can remove a default port or an empty fragment.
    const authorize = /^https:\/\/[A-Za-z.]+\/(?:cai\/)?oauth\/authorize\?([^#]+)$/.exec(match[0]);
    if (!authorize) continue;
    const query = authorize[1]!;
    const short = CLAUDE_SHORT_AUTHORIZE_ORIGINS.has(url.origin) && /^[A-Za-z0-9_-]{8,256}$/.test(query);
    const fields = query.split("&").every((field) => field.includes("="))
      && [...url.searchParams].every(([key, value]) => AUTHORIZE_FIELDS.has(key) && (key !== "code" || value === "true"));
    if (short || fields) {
      return { kind: "url", url: url.href, acceptsCode: true };
    }
  }
}

export type ProviderService = ReturnType<typeof createProviderService>;

const READY_REUSE_MS = 30_000;

type ModelProbe = { result: Promise<ProviderModels>; discard: boolean; offline: boolean };

export function createProviderService(
  storage: ProviderStorage,
  runtime: ProviderRuntimeCatalog = createProviderRuntimeCatalog(storage.installed),
  options: { modelCacheFile?: string; now?: () => number } = {},
) {
  const active = new Map<string, { process: ProviderLoginProcess; login?: Login; answered?: boolean }>();
  const running = new Set<string>();
  const clock = options.now ?? (() => Date.now());
  const catalogs = createProviderModelCache(options.modelCacheFile, clock);
  const probes = new Map<Release["id"], ModelProbe>();
  const readiness = new Map<string, Promise<boolean>>();
  const lastReady = new Map<string, { value: boolean; version: string; at: number; stale?: true }>();
  const usage = new Map<Release["id"], Map<ProviderUsageWindow["kind"], ProviderUsageWindow>>();
  const accountChangedAt = new Map<Release["id"], number>();

  function clearUsage(id: Release["id"]) {
    usage.delete(id);
    accountChangedAt.set(id, clock());
  }

  function ready(release: Release) {
    const { id } = release;
    const existing = readiness.get(id);
    if (existing) return existing;
    const probe = Promise.resolve().then(() => storage.ready(release)).then((value) => {
      const before = lastReady.get(id);
      lastReady.set(id, { value, version: release.version, at: clock() });
      // A different account can offer different models. Optional sign-in providers list models either way.
      const changed = before?.version === release.version && before.value !== value;
      const cached = catalogs.get(id);
      if (!cached?.offline && (changed || (!value && !release.signInOptional)) && cached?.version === release.version) catalogs.delete(id);
      return value;
    }).finally(() => readiness.delete(id));
    readiness.set(id, probe);
    return probe;
  }

  // Each check starts a short-lived container. The providers page must not start one per provider at every
  // load: a recent answer is reused, an old one is served while a fresh check runs, a changed one is awaited.
  function knownReady(release: Release) {
    const known = lastReady.get(release.id);
    if (!known || known.stale || known.version !== release.version) return ready(release);
    if (clock() - known.at > READY_REUSE_MS) void ready(release).catch(() => {});
    return known.value;
  }

  function changed(id: string) {
    const known = lastReady.get(id);
    if (known) known.stale = true;
  }

  async function status(id: ProviderSetting["id"], probeReadiness = true): Promise<ProviderSetting> {
    const { latest, active: installed, offered, previous, updateVersion, update, installTask } = await runtime.state(id);
    const cached = catalogs.get(id);
    if (cached && cached.version !== installed?.version) catalogs.delete(id);
    if (!latest) return { id, version: null, versions: [], status: "unavailable", acceptsKey: false };
    const release = installed ?? latest;
    const attempt = active.get(id);
    // Progress polling during a command and model invalidation use the last observed readiness.
    const known = lastReady.get(id);
    const connected = Boolean(installed && !attempt && (probeReadiness
      ? running.has(id) ? known?.value : await knownReady(release)
      : known?.version === release.version && known.value));
    const signedIn = release.signInOptional ? connected : undefined;
    const state = attempt ? "connecting" : installed ? release.signInOptional || connected ? "ready" : "signed_out" : "not_installed";
    const now = clock();
    const windows = [...(usage.get(id)?.values() ?? [])].filter((sample) =>
      now < (sample.resetsAt === undefined ? sample.observedAt + USAGE_WITHOUT_RESET_MS : sample.resetsAt * 1000),
    );
    return {
      id, version: installed?.version ?? null,
      versions: [...new Set(offered ? [offered.version, latest.version] : [latest.version])].filter((version) => !blockedVersion(id, version)),
      status: state,
      ...(updateVersion ? { updateVersion } : {}),
      ...(update ? { update } : {}), ...(installTask ? { installTask } : {}),
      // Going back to the release offered as the update is what Update already does.
      ...(previous && previous.version !== updateVersion ? { previousVersion: previous.version } : {}),
      ...(state === "ready" && signedIn !== false && windows.length ? { usage: windows } : {}),
      acceptsKey: acceptsHostKey(release), ...(release.signInOptional ? { signInOptional: true as const, signedIn } : {}),
      ...(attempt?.login ? { login: attempt.login } : {}),
    };
  }

  function observe(release: Release, process: ProviderLoginProcess): void {
    const attempt: { process: ProviderLoginProcess; login?: Login; answered?: boolean } = { process };
    active.set(release.id, attempt);
    const inspect = async () => {
      let tail = "";
      let size = 0;
      const decoder = new TextDecoder();
      for await (const chunk of process.output) {
        size += chunk.byteLength;
        if (size > 128 * 1024) throw new Error("provider login output limit exceeded");
        // Login output stays in the supervisor. Only a typed, allowlisted challenge may leave it.
        tail = (tail + decoder.decode(chunk, { stream: true })).slice(-8192);
        const text = terminalText(tail);
        const complete = text.lastIndexOf("\n");
        if (!attempt.answered && complete !== -1) attempt.login ??= loginPrompt(release, text.slice(0, complete + 1));
      }
    };
    void Promise.all([process.completed, inspect()]).catch(() => process.stop().catch(() => {})).finally(() => {
      if (active.get(release.id) === attempt) active.delete(release.id);
      changed(release.id);
    });
  }

  async function models(id: ProviderSetting["id"], offline = false): Promise<ProviderModels> {
    if (!offline && process.env.MODEL_GATEWAY_ENABLED === "true" && OwnerSubscriptionProviderSchema.safeParse(id).success) {
      throw new ProviderRefusal("unavailable");
    }
    if (active.has(id) || running.has(id)) throw new ProviderRefusal("conflict");
    const existing = probes.get(id);
    if (existing) {
      if (!existing.discard && existing.offline === offline) return existing.result;
      // Wait for a probe with different options or a discarded result to release the computer.
      await existing.result.catch(() => {});
      return models(id, offline);
    }

    const probe: ModelProbe = {
      discard: false, offline,
      result: Promise.resolve().then(async () => {
        // Only verify the active installation. Full status can also verify a rollback candidate.
        const release = await runtime.resolveInstalled(id);
        const cached = catalogs.get(id);
        if (cached && cached.version !== release?.version) catalogs.delete(id);
        if (!release && !runtime.latestRelease(id)) throw new ProviderRefusal("not_found");
        if (!release) throw new ProviderRefusal("conflict");
        const fresh = catalogs.fresh(id, release.version, offline);
        if (fresh) return fresh;
        if (!offline && !release.signInOptional && !await ready(release)) throw new ProviderRefusal("conflict");

        const value = await (offline ? storage.models(release, true) : storage.models(release));
        if (!value.models.length) throw new ProviderRefusal("unavailable");
        const known = lastReady.get(id);
        const signedOut = !offline && !release.signInOptional && known?.value === false && known.version === release.version;
        if (!probe.discard && !signedOut) catalogs.set(id, release.version, value, offline);
        return value;
      }).finally(() => probes.delete(id)),
    };
    probes.set(id, probe);
    return probe.result;
  }

  return {
    list: async () => ({
      providers: await Promise.all(ProviderIdSchema.options.map((id) => status(id))),
      ...(runtime.checks ? { checkForCliUpdates: runtime.checks.enabled() } : {}),
    }),
    configureUpdates(checkForCliUpdates: boolean) {
      if (!runtime.checks) throw new ProviderRefusal("unavailable");
      runtime.checks.configure(checkForCliUpdates);
      return { checkForCliUpdates };
    },
    status,
    recordUsage(id: Release["id"], { sessionStartedAt, windows }: ProviderUsageReport) {
      if (!reportsProviderUsage(id)) return;
      const now = clock();
      if (active.has(id) || sessionStartedAt <= (accountChangedAt.get(id) ?? 0) || sessionStartedAt > now) return;
      const samples = usage.get(id) ?? new Map<ProviderUsageWindow["kind"], ProviderUsageWindow>();
      for (const window of windows) {
        if (window.observedAt < sessionStartedAt || window.observedAt > now) continue;
        if (window.observedAt >= (samples.get(window.kind)?.observedAt ?? 0)) samples.set(window.kind, window);
      }
      if (samples.size) usage.set(id, samples);
    },
    models,
    async command(id: ProviderSetting["id"], command: ProviderCommand): Promise<ProviderSetting> {
      if (command.action === "check") {
        void runtime.checks?.check(id)?.catch(() => {});
        return status(id);
      }
      if (running.has(id)) throw new ProviderRefusal("conflict");
      if (command.action === "refresh_models") {
        catalogs.delete(id);
        const probe = probes.get(id);
        if (probe) probe.discard = true;
        return status(id, false);
      }
      running.add(id);
      try {
        await probes.get(id)?.result.catch(() => {});
        await readiness.get(id)?.catch(() => {});
        catalogs.delete(id);
        const { latest, active: release, offered } = await runtime.state(id);
        if (!latest) throw new ProviderRefusal("not_found");
        if (command.action === "install" || command.action === "update") {
          if (active.has(id)) throw new ProviderRefusal("conflict");
          if (release?.version === command.version) return status(id);
          const target = offered?.version === command.version ? offered
            : command.action === "install" && !release && latest.version === command.version ? latest : undefined;
          if (!target || blockedVersion(id, target.version) || (command.action === "update" && !release)) throw new ProviderRefusal("conflict");
          const installed = await runtime.install(target, release, (stage) => storage.install(target, stage, Boolean(release || target !== latest)));
          if (installed === undefined) throw new ProviderRefusal("conflict");
        } else if (command.action === "rollback" || command.action === "skip") {
          if (active.has(id) || !await runtime[command.action](id, command.version)) throw new ProviderRefusal("conflict");
        } else {
          if (!release) throw new ProviderRefusal("conflict");
          const attempt = active.get(id);
          switch (command.action) {
            case "connect":
              if (attempt) throw new ProviderRefusal("conflict");
              observe(release, await storage.connect(release));
              clearUsage(id);
              break;
            case "answer":
              if (attempt?.login?.kind !== "url" || !attempt.login.acceptsCode) throw new ProviderRefusal("conflict");
              await attempt.process.write(command.code);
              attempt.answered = true;
              delete attempt.login;
              break;
            case "key":
              if (!acceptsHostKey(release) || attempt) throw new ProviderRefusal("conflict");
              // Pi's key names the variable it is for (NAME=value), one of the allowed key variables.
              if (release.key === AGENT_NAMED_KEY && !parseNamedAgentKey(command.key)) throw new ProviderRefusal("conflict");
              await storage.setKey(release, command.key);
              clearUsage(id);
              break;
            case "disconnect":
              await attempt?.process.stop();
              active.delete(id);
              await storage.disconnect(release);
              clearUsage(id);
              break;
          }
        }
        return status(id);
      } finally {
        running.delete(id);
        changed(id);
      }
    },
  };
}
