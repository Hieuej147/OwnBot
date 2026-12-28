import { expect, test } from "vitest";
import { agentCatalog, agentLaunchEnvironment } from "../../agent-computer/src/agent-stdio.ts";
import { agentKeyEnvironment, OPENCODE_GO_KEY } from "../../../packages/contracts/src/sandbox.ts";
import { PROVIDER_RELEASES, inspectProviderRelease, providerReleases, providerVolumeLabels, providerVolumeNames } from "./provider-lock.ts";

test("every provider release declares how native web search is supplied", () => {
  for (const release of PROVIDER_RELEASES) {
    expect(["server", "config", "none", "provider-config", "unverified"], release.id).toContain(release.nativeWebSearch?.mode);
  }
});

test.each([undefined, "fixture-key"])("OpenCode presets Exa and keeps permission requests with Go key %s", (key) => {
  const release = inspectProviderRelease("opencode")!;
  expect(release.nativeWebSearch.mode).toBe("config");
  expect(release.hosts).toContain("mcp.exa.ai");
  const profile = agentCatalog(new Map(), {
    OWNBOT_AGENT_PROVIDER: release.id, OWNBOT_AGENT_ENTRY: `/opt/ownbot/provider-runtime/${release.entry}`,
    OWNBOT_AGENT_ENV: JSON.stringify(release.home), OWNBOT_AGENT_KEY_ENV: release.key,
  }).get(release.id)!;
  const env = agentLaunchEnvironment(profile, key ? agentKeyEnvironment(OPENCODE_GO_KEY, key) : {});
  expect(JSON.parse(env[OPENCODE_GO_KEY]!)).toEqual({
    shell: "/opt/ownbot/bin/jailed-bash",
    websearch: { provider: "exa" },
    permissions: ["shell", "edit", "websearch"].map((action) => ({ action, resource: "*", effect: "ask" })),
    ...(key ? { provider: { "opencode-go": { options: { apiKey: key } } } } : {}),
  });
});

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
