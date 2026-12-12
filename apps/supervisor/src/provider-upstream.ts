import type { ProviderId } from "../../../packages/contracts/src/providers.ts";
import { claudeArtifactUrl, inspectProviderRelease, providerReleases, type ProviderArtifact, type ProviderRelease } from "./provider-lock.ts";
import { compareProviderVersions } from "./provider-versions.ts";

const REGISTRY = "https://registry.npmjs.org";
const CLAUDE_SDK = "@anthropic-ai/claude-agent-sdk";
const MUSE_CHANNEL = "https://api.meta.ai/muse-code/channels/muse-stable";
const DEVIN_MANIFEST = "https://static.devin.ai/cli/current/manifest.json";
const architectures = ["x64", "arm64"] as const;
const metadataHosts = new Set(["api.github.com", "registry.npmjs.org", "api.meta.ai", "lookaside.facebook.com", "static.devin.ai"]);
const stable = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/;
const museBuild = /^(0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}-R[1-9]\d{0,8}(?:\.(?:0|[1-9]\d{0,8}))?$/;
const sha256 = /^[a-f0-9]{64}$/;

export type ReleaseCoordinates = Pick<ProviderRelease, "version" | "artifacts">;
export type UpstreamRelease = ReleaseCoordinates & {
  notesUrl: string;
  publishedAt?: string;
};

type Source = { kind: "github" } | { kind: "npm"; notes: string; umbrella?: string }
  | { kind: "muse" | "devin" };
const sources: Partial<Record<ProviderId, Source>> = {
  claude: { kind: "npm", umbrella: CLAUDE_SDK, notes: `${REGISTRY}/${CLAUDE_SDK}-linux-x64/` },
  codex: { kind: "github" }, pi: { kind: "github" }, copilot: { kind: "github" },
  kimi: { kind: "github" }, mistral: { kind: "github" }, antigravity: { kind: "github" },
  opencode: { kind: "npm", umbrella: "@opencode/cli", notes: "https://github.com/anomalyco/opencode/releases/tag/v" },
  cline: { kind: "npm", notes: "https://github.com/cline/cline/releases/tag/cli-v" },
  muse: { kind: "muse" }, devin: { kind: "devin" },
};

export function sourceProvider(id: ProviderId): ProviderId {
  return id === "deepseek" || id === "inception" || id === "openrouter" ? "pi" : id;
}

export function hasUpstream(id: ProviderId): boolean {
  return sources[sourceProvider(id)] !== undefined;
}

export function upstreamPinReason(id: ProviderId): string | undefined {
  if (hasUpstream(id)) return;
  if (id === "hermes") return "Pinned to the verified Python runtime, source and dependencies shipped by this host.";
  if (id === "cursor" || id === "grok") return "Pinned because the publisher does not provide artifact hashes.";
}

type JsonRecord = Record<string, unknown>;
const record = (value: unknown): JsonRecord =>
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
const string = (value: unknown) => typeof value === "string" ? value : "";
function published(value: unknown) {
  const millis = Date.parse(string(value));
  return Number.isFinite(millis) ? new Date(millis).toISOString() : undefined;
}

export class ReleaseRateLimit extends Error {
  readonly retryMs: number;
  constructor(retryMs: number) {
    super("Publisher rate limited update checks");
    this.retryMs = retryMs;
  }
}

export function createReleaseReader(fetcher: typeof fetch = fetch, now = Date.now) {
  const cache = new Map<string, { etag: string | null; modified: string | null; value: JsonRecord }>();
  const pause = new Map<string, number>();
  return async (address: string, limit = 1024 ** 2, signal?: AbortSignal): Promise<JsonRecord> => {
    const url = new URL(address);
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash || !metadataHosts.has(url.hostname)) {
      throw new Error("Untrusted provider metadata origin");
    }
    const remaining = (pause.get(url.hostname) ?? 0) - now();
    if (remaining > 0) throw new ReleaseRateLimit(remaining);
    const previous = cache.get(address);
    const timeout = AbortSignal.timeout(8_000);
    const response = await fetcher(url, {
      redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        Accept: url.hostname === "api.github.com" ? "application/vnd.github+json" : "application/json",
        "User-Agent": "OwnBot-CLI-Updates",
        ...(previous?.etag ? { "If-None-Match": previous.etag } : {}),
        ...(previous?.modified ? { "If-Modified-Since": previous.modified } : {}),
      },
    });
    if (response.status === 304 && previous) return previous.value;
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
      await response.body?.cancel();
      if (response.status === 403 || response.status === 429) {
        const retry = response.headers.get("retry-after") ?? "";
        const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000 - now();
        const delay = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now();
        const retryMs = Math.min(24 * 60 * 60_000, Math.max(60_000, delay > 0 ? delay : reset > 0 ? reset : 60 * 60_000));
        pause.set(url.hostname, now() + retryMs);
        throw new ReleaseRateLimit(retryMs);
      }
      if (Number(response.headers.get("content-length")) > limit) throw new Error("Provider metadata size limit exceeded");
      throw new Error("Provider metadata request failed");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let value = "";
    let bytes = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > limit) throw new Error("Provider metadata size limit exceeded");
        value += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const json: unknown = JSON.parse(value + decoder.decode());
    if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("Invalid provider metadata");
    const parsed = record(json);
    const etag = response.headers.get("etag");
    const modified = response.headers.get("last-modified");
    if (etag || modified) {
      // Packuments can be large. Cache only the release timestamps used by the parser.
      cache.set(address, { etag, modified, value: limit > 1024 ** 2 ? { time: parsed.time } : parsed });
      if (cache.size > 32) cache.delete(cache.keys().next().value!);
    }
    return parsed;
  };
}

type ReadMetadata = ReturnType<typeof createReleaseReader>;

function artifactUrl(template: ProviderRelease, arch: typeof architectures[number], version: string) {
  if (template.id === "claude") return claudeArtifactUrl(arch, version);
  return template.artifacts[arch].url.replaceAll(template.version, version);
}

function npmPackageVersion(url: string) {
  return /-(\d+\.\d+\.\d+)\.tgz$/.exec(url)?.[1] ?? "";
}

function releaseNotes(source: Source, x64Url: string, version: string) {
  switch (source.kind) {
    case "npm": return source.notes + (source.umbrella === CLAUDE_SDK ? npmPackageVersion(x64Url) : version);
    case "muse": return x64Url.replace(/&file=[^&]+$/, "&file=manifest.json");
    case "devin": return DEVIN_MANIFEST;
    case "github": return x64Url.replace(/\/releases\/download\/([^/]+)\/[^/]+$/, "/releases/tag/$1");
  }
}

/** Decode the persisted coordinates, including those from the old full-release format. */
export function readReleaseCoordinates(id: ProviderId, input: unknown): ReleaseCoordinates {
  const value = record(input);
  const version = string(value.version);
  const source = sources[sourceProvider(id)];
  const templates = providerReleases(id);
  const pin = templates.find((release) => release.version === version);
  if ((value.id !== undefined && value.id !== id) || (!pin && (!source || !(source.kind === "muse" ? museBuild : stable).test(version)))) {
    throw new Error("Invalid provider release version");
  }
  const artifacts = record(value.artifacts);
  const artifactVersion = id === "claude" ? npmPackageVersion(string(record(artifacts.x64).url)) : version;
  function readArtifact(arch: typeof architectures[number]): ProviderArtifact {
    const item = record(artifacts[arch]);
    const url = string(item.url);
    if (pin) {
      const expected = pin.artifacts[arch];
      if (url === expected.url && item.sha256 === expected.sha256 && item.sha512 === expected.sha512) return expected;
    }
    if (source && (id !== "claude" || stable.test(artifactVersion))
      && templates.some((template) => url === artifactUrl(template, arch, artifactVersion))) {
      const hex512 = string(item.sha512);
      const hex256 = string(item.sha256);
      if (source.kind === "npm" && item.sha256 === undefined && /^[a-f0-9]{128}$/.test(hex512)) return { url, sha512: hex512 };
      if (!pin && source.kind !== "npm" && item.sha512 === undefined && sha256.test(hex256)) return { url, sha256: hex256 };
    }
    throw new Error("Invalid provider release artifact");
  }
  return { version, artifacts: { x64: readArtifact("x64"), arm64: readArtifact("arm64") } };
}

export function readUpstreamRelease(id: ProviderId, input: unknown): UpstreamRelease {
  const source = sources[id];
  if (!source) throw new Error("Invalid provider update source");
  const coordinates = readReleaseCoordinates(id, input);
  return { ...coordinates, notesUrl: releaseNotes(source, coordinates.artifacts.x64.url, coordinates.version),
    publishedAt: published(record(input).publishedAt) };
}

export async function fetchProviderRelease(id: ProviderId, read: ReadMetadata, unverified?: () => void): Promise<UpstreamRelease | undefined> {
  const canonical = sourceProvider(id);
  const source = sources[canonical];
  const template = inspectProviderRelease(canonical);
  if (!source || !template) return;
  const newer = (version: string) => (source.kind === "muse" ? museBuild : stable).test(version)
    && compareProviderVersions(version.replace("-R", "-"), template.version.replace("-R", "-")) > 0;

  if (source.kind === "github") {
    const pin = new URL(template.artifacts.x64.url);
    const [, owner, repo, , , pinnedTag] = pin.pathname.split("/");
    const prefix = pinnedTag!.slice(0, -template.version.length);
    const release = await read(`https://api.github.com/repos/${owner}/${repo}/releases/latest`);
    const tag = string(release.tag_name);
    const version = tag.slice(prefix.length);
    if (!tag.startsWith(prefix) || !newer(version) || release.prerelease || release.draft) return;
    const assets: unknown[] = Array.isArray(release.assets) ? release.assets : [];
    const resolve = (arch: typeof architectures[number]): ProviderArtifact | undefined => {
      const url = artifactUrl(template, arch, version);
      const asset = assets.map(record).find((entry) => entry.name === url.split("/").at(-1) && entry.browser_download_url === url);
      const digest = /^sha256:([a-f0-9]{64})$/.exec(string(asset?.digest));
      if (digest) return { url, sha256: digest[1]! };
    };
    const x64 = resolve("x64");
    const arm64 = resolve("arm64");
    if (x64 && arm64) return { version, artifacts: { x64, arm64 }, publishedAt: published(release.published_at),
      notesUrl: releaseNotes(source, x64.url, version) };
    unverified?.();
    return;
  }

  if (source.kind === "npm") {
    const packages = architectures.map((arch) => new URL(template.artifacts[arch].url).pathname.split("/-/")[0]!);
    const head = await read(`${REGISTRY}${source.umbrella ? `/${source.umbrella}` : packages[0]}/latest`);
    const claude = source.umbrella === CLAUDE_SDK;
    const dependencies = record(head.optionalDependencies);
    // The SDK manifest declares the CLI version and the exact platform packages that ship it.
    const packageVersion = claude ? string(dependencies[packages[0]!.slice(1)]) : string(head.version);
    const version = claude ? string(head.claudeCodeVersion) : packageVersion;
    if (claude && (head.name !== CLAUDE_SDK || !stable.test(string(head.version)) || !stable.test(version)
      || !stable.test(packageVersion) || packages.some((name) => dependencies[name.slice(1)] !== packageVersion))) {
      unverified?.();
      return;
    }
    if (!newer(version)) return;
    const [x64, arm64] = await Promise.all(packages.map(async (name, index): Promise<ProviderArtifact | undefined> => {
      const manifest = index === 0 && !source.umbrella ? head : await read(`${REGISTRY}${name}/${packageVersion}`);
      if (claude && (manifest.name !== name.slice(1) || (manifest.claudeCodeVersion !== undefined && manifest.claudeCodeVersion !== version))) return;
      const dist = record(manifest.dist);
      const url = artifactUrl(template, architectures[index]!, packageVersion);
      const integrity = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(string(dist.integrity))?.[1];
      if (manifest.version === packageVersion && dist.tarball === url && integrity) {
        const hash = Buffer.from(integrity, "base64");
        if (hash.length === 64 && hash.toString("base64") === integrity) return { url, sha512: hash.toString("hex") };
      }
    }));
    if (x64 && arm64) {
      const timestamps = await read(`${REGISTRY}${packages[0]}`, 4 * 1024 ** 2).catch(() => undefined);
      return { version, artifacts: { x64, arm64 }, notesUrl: releaseNotes(source, x64.url, version),
        publishedAt: published(record(timestamps?.time)[packageVersion]) };
    }
    unverified?.();
    return;
  }

  const channel = await read(source.kind === "muse" ? MUSE_CHANNEL : DEVIN_MANIFEST);
  const version = string(channel.version);
  if (!newer(version)) return;
  const manifestUrl = source.kind === "muse"
    ? artifactUrl(template, "x64", version).replace(/&file=[^&]+$/, "&file=manifest.json") : DEVIN_MANIFEST;
  const manifest = source.kind === "muse" ? await read(manifestUrl) : channel;
  if (manifest.version !== version || (source.kind === "muse" && manifest.checksum_algorithm !== "sha256")) {
    unverified?.();
    return;
  }
  const resolve = (arch: typeof architectures[number]): ProviderArtifact | undefined => {
    const url = artifactUrl(template, arch, version);
    const asset = source.kind === "muse"
      ? record(record(manifest.artifacts)[arch === "x64" ? "x86_linux" : "aarch64_linux"])
      : record(record(manifest.platforms)[arch === "x64" ? "x86_64-unknown-linux" : "aarch64-unknown-linux"]);
    const digest = string(source.kind === "muse" ? asset.checksum : asset.sha256);
    const actual = URL.parse(string(asset.url));
    const expected = new URL(url);
    actual?.searchParams.sort();
    expected.searchParams.sort();
    if (actual?.href === expected.href && sha256.test(digest)) return { url, sha256: digest };
  };
  const x64 = resolve("x64");
  const arm64 = resolve("arm64");
  if (x64 && arm64) return {
    version, artifacts: { x64, arm64 }, publishedAt: published(manifest.published_at ?? channel.published_at),
    notesUrl: releaseNotes(source, x64.url, version),
  };
  unverified?.();
}
