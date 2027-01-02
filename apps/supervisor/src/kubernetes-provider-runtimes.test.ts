import { expect, it } from "vitest";
import { kubernetesProviderRuntimes } from "./kubernetes-provider-runtimes.ts";
import { providerLoginCommand, providerStatusCommand } from "./provider-docker.ts";
import { PROVIDER_RELEASES, inspectProviderRelease } from "./provider-lock.ts";

it("describes each pinned release's Kubernetes sign-in with the Docker commands", () => {
  const ids = [...new Set(PROVIDER_RELEASES.map(({ id }) => id))];
  const runtimes = kubernetesProviderRuntimes(ids.map((id) => `${id}=${id}-runtime`));
  expect(Object.keys(runtimes)).toEqual(ids);
  for (const id of ids) {
    const release = inspectProviderRelease(id)!;
    const runtime = runtimes[id]!;
    expect(runtime).toMatchObject({ claim: `${id}-runtime`, version: release.version, entry: release.entry, hosts: release.hosts });
    expect(runtime.signIn.login).toEqual(providerLoginCommand(release));
    expect(runtime.signIn.status).toEqual(providerStatusCommand(release));
    expect(runtime.signIn.home).toEqual(release.home);
    expect(runtime.signIn.catalog.protocol).toBe(release.catalog.protocol);
  }
  const codex = inspectProviderRelease("codex")!;
  expect(kubernetesProviderRuntimes([`codex=codex-pinned@${codex.version}`]).codex?.version).toBe(codex.version);
});

it("refuses unknown providers, versions and claim names", () => {
  for (const spec of ["nope=claim", "codex=claim@0.0.0-missing", "codex=Bad_Claim", "codex"]) {
    expect(() => kubernetesProviderRuntimes([spec])).toThrow("Unknown provider runtime");
  }
});
