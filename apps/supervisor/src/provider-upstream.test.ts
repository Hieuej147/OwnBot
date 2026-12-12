import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, vi } from "vitest";
import { inspectProviderRelease } from "./provider-lock.ts";
import { withVerifiedProviderArchive } from "./provider-install.ts";
import { createReleaseReader, fetchProviderRelease, readReleaseCoordinates, readUpstreamRelease, upstreamPinReason } from "./provider-upstream.ts";

const sha = "a".repeat(64);
const npmHash = Buffer.alloc(64, 0xab).toString("base64");
const stable = "9999.1.0";
const artifacts = (id: string) => inspectProviderRelease(id)!.artifacts;
const fixture = (value: unknown, headers?: Record<string, string>) => new Response(JSON.stringify(value), { headers });

test.each(["codex", "pi", "copilot", "kimi", "mistral", "antigravity"] as const)(
  "%s requires a stable tag, exact asset coordinates and both GitHub hashes", async (id) => {
    const cases = [undefined, "hash", "host", "rc", "old"];
    for (const invalid of cases) {
      const release = inspectProviderRelease(id)!;
      const version = invalid === "old" ? release.version : invalid === "rc" ? `${stable}-rc.1` : stable;
      const urls = Object.values(release.artifacts).map(({ url }) => url.replaceAll(release.version, version));
      const body = {
        tag_name: urls[0]!.split("/").at(-2), published_at: "2026-11-11T00:00:00Z",
        assets: urls.map((url, i) => ({
          name: url.split("/").at(-1), browser_download_url: invalid === "host" ? url.replace("github.com", "github.com.example") : url,
          digest: invalid === "hash" && i === 1 ? null : `sha256:${sha}`,
        })),
      };
      const fetcher = vi.fn<typeof fetch>(async () => fixture(body));
      const unverified = vi.fn();
      const result = await fetchProviderRelease(id, createReleaseReader(fetcher), unverified);
      expect(result?.version).toBe(invalid ? undefined : stable);
      expect(unverified).toHaveBeenCalledTimes(invalid === "hash" || invalid === "host" ? 1 : 0);
    }
  },
);

test.each(["opencode", "cline"] as const)("%s reads both npm platform integrities", async (id) => {
  const x64 = artifacts(id).x64.url.replace(inspectProviderRelease(id)!.version, stable);
  const arm64 = x64.replaceAll("x64", "arm64");
  for (const invalid of [undefined, "hash", "host", "rc"]) {
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/latest") && !path.includes("linux")) return fixture({ version: stable });
      if (!path.endsWith("/latest") && !path.endsWith(stable)) return fixture({ time: { [stable]: "2026-11-11T00:00:00Z" } });
      const arm = path.includes("arm64");
      return fixture({ version: invalid === "rc" ? `${stable}-rc.1` : stable, dist: {
        tarball: invalid === "host" ? "https://wrong.example/release.tgz" : arm ? arm64 : x64,
        integrity: invalid === "hash" && arm ? undefined : `sha512-${npmHash}`,
      } });
    });
    const result = await fetchProviderRelease(id, createReleaseReader(fetcher));
    expect(result?.artifacts.arm64).toEqual(invalid ? undefined : { url: arm64, sha512: "ab".repeat(64) });
    expect(result?.publishedAt).toBe(invalid ? undefined : "2026-11-11T00:00:00.000Z");
  }
});

test.each(["verified", "missing mapping", "different packages", "different CLI", "wrong package version", "missing hash"])(
  "Claude offers the manifest's CLI version only with matching npm platform metadata (%s)", async (outcome) => {
    const cliVersion = "2.5.17";
    const packageVersion = "0.4.42";
    const sdk = "@anthropic-ai/claude-agent-sdk";
    const x64 = `${sdk}-linux-x64`;
    const arm64 = `${sdk}-linux-arm64`;
    const tarball = (arch: "x64" | "arm64") => `https://registry.npmjs.org/${sdk}-linux-${arch}/-/claude-agent-sdk-linux-${arch}-${packageVersion}.tgz`;
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === `/${sdk}/latest`) return fixture({ name: sdk, version: packageVersion,
        claudeCodeVersion: outcome === "missing mapping" ? undefined : cliVersion,
        optionalDependencies: { [x64]: packageVersion, [arm64]: outcome === "different packages" ? "0.4.43" : packageVersion },
      });
      if (path === `/${x64}`) return fixture({ time: { [packageVersion]: "2026-11-11T00:00:00Z" } });
      const arm = path === `/${arm64}/${packageVersion}`;
      expect(path).toBe(`/${arm ? arm64 : x64}/${packageVersion}`);
      return fixture({ name: arm ? arm64 : x64, version: arm && outcome === "wrong package version" ? "0.4.43" : packageVersion,
        claudeCodeVersion: arm && outcome === "different CLI" ? "2.5.18" : undefined,
        dist: { tarball: tarball(arm ? "arm64" : "x64"), integrity: arm && outcome === "missing hash" ? undefined : `sha512-${npmHash}` },
      });
    });
    const unverified = vi.fn();
    const result = await fetchProviderRelease("claude", createReleaseReader(fetcher), unverified);
    if (outcome !== "verified") {
      expect(result).toBeUndefined();
      expect(unverified).toHaveBeenCalledOnce();
      return;
    }
    expect(unverified).not.toHaveBeenCalled();
    expect(result).toEqual({ version: cliVersion, notesUrl: `https://registry.npmjs.org/${x64}/${packageVersion}`,
      publishedAt: "2026-11-11T00:00:00.000Z", artifacts: {
        x64: { url: tarball("x64"), sha512: "ab".repeat(64) }, arm64: { url: tarball("arm64"), sha512: "ab".repeat(64) },
      },
    });
    expect(readUpstreamRelease("claude", result)).toEqual(result);
    for (const url of [tarball("arm64").replace(packageVersion, "0.4.43"), `${tarball("arm64")}?mirror=1`, tarball("arm64").replace("registry.npmjs.org", "example.com")]) {
      expect(() => readReleaseCoordinates("claude", { ...result, artifacts: {
        ...result!.artifacts, arm64: { ...result!.artifacts.arm64, url },
      } })).toThrow("Invalid provider release artifact");
    }
  },
);

test("Cursor and Grok still use their pins and publisher-hash reason", async () => {
  const read = vi.fn();
  for (const id of ["cursor", "grok"] as const) {
    expect(upstreamPinReason(id)).toBe("Pinned because the publisher does not provide artifact hashes.");
    expect(await fetchProviderRelease(id, read)).toBeUndefined();
  }
  expect(upstreamPinReason("claude")).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
});

test.each(["devin", "muse"] as const)("%s accepts only matching hashed vendor artifacts", async (id) => {
  const version = id === "muse" ? `${stable}-R5500.2` : stable;
  const template = inspectProviderRelease(id)!;
  const [x64, arm64] = Object.values(template.artifacts).map(({ url }) => url.replaceAll(template.version, version));
  for (const invalid of [undefined, "hash", "host"]) {
    const asset = (url: string | undefined, omit = false) => ({
      url: invalid === "host" ? "https://wrong.example/cli" : url,
      ...(omit ? {} : id === "muse" ? { checksum: sha } : { sha256: sha }),
    });
    const body = id === "devin"
      ? { version, platforms: { "x86_64-unknown-linux": asset(x64), "aarch64-unknown-linux": asset(arm64, invalid === "hash") } }
      : { version, checksum_algorithm: "sha256", artifacts: { x86_linux: asset(x64), aarch64_linux: asset(arm64, invalid === "hash") } };
    const fetcher = vi.fn<typeof fetch>(async (url) => fixture(String(url).includes("muse-stable") ? { version } : body));
    expect((await fetchProviderRelease(id, createReleaseReader(fetcher)))?.version).toBe(invalid ? undefined : version);
  }
});

test("metadata requests revalidate, reject large bodies and redirects, and respect rate limiting", async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(fixture({ version: stable }, { etag: '"fixture"' }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(new Response("x".repeat(1024 ** 2 + 1)))
    .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://wrong.example/" } }))
    .mockResolvedValueOnce(new Response(null, { status: 403, headers: { "retry-after": "3600" } }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "7200" } }));
  let now = 0;
  const read = createReleaseReader(fetcher, () => now);
  const url = "https://api.github.com/repos/earendil-works/pi/releases/latest";
  expect(await read(url)).toEqual({ version: stable });
  expect(await read(url)).toEqual({ version: stable });
  expect(fetcher.mock.calls[1]?.[1]?.headers).toHaveProperty("If-None-Match", '"fixture"');
  await expect(read(url)).rejects.toThrow("metadata size");
  await expect(read(url)).rejects.toThrow("metadata request");
  await expect(read(url)).rejects.toMatchObject({ retryMs: 3_600_000 });
  await expect(read(url)).rejects.toMatchObject({ retryMs: 3_600_000 });
  now += 3_600_000;
  await expect(read(url)).rejects.toMatchObject({ retryMs: 7_200_000 });
  await expect(read("https://api.github.com.example/")).rejects.toThrow("metadata origin");
  expect(fetcher).toHaveBeenCalledTimes(6);
});

test("the existing archive verifier checks npm SHA-512 before releasing the file", async () => {
  const contents = "archive fixture";
  vi.stubGlobal("fetch", vi.fn(async () => new Response(contents)));
  try {
    const use = vi.fn((file: string) => readFile(file, "utf8"));
    const url = "https://registry.npmjs.org/@cline/cli-linux-x64/-/cli-linux-x64-3.0.68.tgz";
    await expect(withVerifiedProviderArchive({ url, sha512: createHash("sha512").update(contents).digest("hex") }, use)).resolves.toBe(contents);
    await expect(withVerifiedProviderArchive({ url, sha512: "0".repeat(128) }, use)).rejects.toThrow("checksum mismatch");
    expect(use).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

test.each(["https://codeload.github.com/unrelated", "https://registry.npmjs.org/unrelated", "https://example.com/release"])(
  "does not follow a GitHub release redirect to %s", async (location) => {
    const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { location } }));
    vi.stubGlobal("fetch", fetch);
    try {
      const use = vi.fn(async () => {});
      await expect(withVerifiedProviderArchive(artifacts("codex").x64, use)).rejects.toThrow("download origin refused");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(use).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
