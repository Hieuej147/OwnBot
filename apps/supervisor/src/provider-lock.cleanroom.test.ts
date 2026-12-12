import { expect, test } from "vitest";
import { inspectProviderRelease, providerReleases, providerVolumeLabels, providerVolumeNames } from "./provider-lock.ts";

test("lookup orders release versions and addresses historical runtime volumes by version", () => {
  const pinned = inspectProviderRelease("codex");
  expect(pinned).toBeDefined();
  if (!pinned) throw new Error("Codex requires a pinned release.");
  const upgrades = [{ ...pinned, version: "8.12.0+repack" }, { ...pinned, version: "8.3.0" }, { ...pinned, version: "8.12.0-rc.1" }];
  expect(providerReleases(pinned.id, upgrades).map(({ version }) => version)).toEqual(["8.12.0+repack", "8.12.0-rc.1", "8.3.0"]);
  expect(providerVolumeNames("cleanroom", upgrades[0]!)).toEqual({
    home: "ownbot-cleanroom-provider-home-codex", runtime: "ownbot-cleanroom-provider-runtime-codex-8.12.0_repack",
  });
  expect(providerVolumeLabels("cleanroom", pinned.id, "runtime")).toEqual({
    "ownbot.deployment": "cleanroom", "ownbot.provider": "codex", "ownbot.provider-volume": "runtime",
  });
  expect(inspectProviderRelease("absent")).toBeUndefined();
  expect(inspectProviderRelease(pinned.id, "1.2.999")).toBeUndefined();
});

test("every retained provider pin specifies an HTTPS artifact and integrity data for both architectures", () => {
  const retained = [
    "codex", "claude", "opencode", "pi", "inception", "deepseek", "openrouter", "grok", "antigravity",
    "cursor", "cline", "muse", "hermes", "kimi", "copilot", "mistral", "devin",
  ];
  for (const id of retained) {
    const release = inspectProviderRelease(id);
    if (!release) throw new Error(`Missing provider release: ${id}`);
    expect(inspectProviderRelease(id, release.version)).toEqual(release);
    for (const arch of ["x64", "arm64"] as const) {
      const artifact = release.artifacts[arch];
      expect(new URL(artifact.url).protocol).toBe("https:");
      expect(Number(Boolean(artifact.sha256)) + Number(Boolean(artifact.sha512))).toBe(1);
    }
  }
});
