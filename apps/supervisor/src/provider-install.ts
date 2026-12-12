import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ProviderArtifact } from "./provider-lock.ts";

export const DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  "registry.npmjs.org", "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com",
  "downloads.cursor.com", "static.devin.ai", "x.ai", "lookaside.facebook.com", "codeload.github.com", "files.pythonhosted.org",
]);
const MAX_DOWNLOAD = 400 * 1024 ** 2;

function redirectsFrom(url: URL): readonly string[] {
  if (url.hostname !== "github.com") return [url.hostname];
  if (/^\/[^/]+\/[^/]+\/archive\//.test(url.pathname)) return ["codeload.github.com"];
  if (/^\/[^/]+\/[^/]+\/releases\/download\//.test(url.pathname)) {
    return ["release-assets.githubusercontent.com", "objects.githubusercontent.com"];
  }
  return [];
}

async function download(url: URL, signal: AbortSignal): Promise<Response> {
  const redirectHosts = redirectsFrom(url);
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash
      || !DOWNLOAD_HOSTS.has(url.hostname) || (redirects !== 0 && !redirectHosts.includes(url.hostname))) {
      throw new Error("provider download origin refused");
    }
    const response = await fetch(url, { redirect: "manual", signal, headers: { "User-Agent": "OwnBot-CLI-Updates" } });
    if (response.status === 200 && response.body) return response;
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) break;
    url = new URL(location, url);
  }
  throw new Error("provider download failed");
}

/** Authentication and installation use separate inputs. This only stages public, pinned archives. */
export async function withVerifiedProviderArchive<T>(
  artifact: ProviderArtifact,
  use: (file: string) => Promise<T>,
  verify?: () => void,
): Promise<T> {
  const signal = AbortSignal.timeout(180_000);
  const target = await mkdtemp(join(tmpdir(), "ownbot-provider-"));
  try {
    const file = join(target, "release.tgz");
    const response = await download(new URL(artifact.url), signal);
    const digest = createHash(artifact.sha512 === undefined ? "sha256" : "sha512");
    const reader = response.body!.getReader();
    async function* chunks() {
      let size = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          size += value.byteLength;
          if (size > MAX_DOWNLOAD) throw new Error("provider download limit exceeded");
          digest.update(value);
          yield value;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
    await pipeline(Readable.from(chunks()), createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal });
    verify?.();
    if (digest.digest("hex") !== (artifact.sha512 ?? artifact.sha256)) throw new Error("provider checksum mismatch");
    return await use(file);
  } finally {
    await rm(target, { recursive: true, force: true });
  }
}
