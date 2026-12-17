import { PROVIDER_RELEASES, providerReleases, type ProviderRelease } from "./provider-lock.ts";
import { compareProviderVersions } from "./provider-versions.ts";
import type { ProviderId } from "../../../packages/contracts/src/providers.ts";
import { blockedVersion, type ProviderUpdateChecks } from "./provider-update-checks.ts";
import { createUpdateState, type InstallStage, type RuntimeSelection, type UpdateStateStore } from "./provider-update-state.ts";
import type { ReleaseCoordinates } from "./provider-upstream.ts";

export function createProviderRuntimeCatalog(
  installed: (release: ProviderRelease) => Promise<boolean>,
  releases: readonly ProviderRelease[] = PROVIDER_RELEASES,
  options: { store?: UpdateStateStore; checks?: ProviderUpdateChecks; discard?: (release: ProviderRelease) => Promise<void> } = {},
) {
  const store = options.store ?? createUpdateState();
  const progress = new Map<ProviderId, InstallStage>();
  const mutating = new Set<ProviderId>();
  const selection = (id: string) => store.read().runtimes?.[id as ProviderId] ?? {};
  function save(id: ProviderId, next: RuntimeSelection) {
    store.write((state) => ({ ...state, runtimes: { ...state.runtimes, [id]: next } }));
  }

  function restore(template: ProviderRelease | undefined, coordinates: ReleaseCoordinates | undefined) {
    return template && coordinates && { ...template, version: coordinates.version, artifacts: coordinates.artifacts };
  }

  async function resolveInstalled(id: string, version?: string): Promise<ProviderRelease | undefined> {
    const pinned = providerReleases(id, releases);
    const [template] = pinned;
    if (!template) return;
    const { active, previous, retained, staging } = selection(id);
    const selected = active && blockedVersion(template.id, active.version) ? [] : [active, previous];
    if (version !== undefined) selected.push(...(retained?.map(({ release }) => release) ?? []));
    const restored = selected.map((coordinates) => restore(template, coordinates));
    const candidates = active ? [...restored, ...pinned] : [...pinned, ...restored];
    for (const release of candidates) {
      if (release && release.version !== staging?.version && (version === undefined || release.version === version)
        && !blockedVersion(release.id, release.version) && await installed(release)
        && selection(id).staging?.version !== release.version) return release;
    }
  }

  function activate(release: ProviderRelease, previous?: ProviderRelease) {
    const current = selection(release.id);
    const retired = current.previous;
    const retained = current.retained?.filter((item) => item.release.version !== release.version
      && item.release.version !== previous?.version) ?? [];
    if (retired && retired.version !== release.version && retired.version !== previous?.version
      && !releases.some((pin) => pin.id === release.id && pin.version === retired.version)) {
      retained.push({ release: retired, since: Date.now() });
    }
    save(release.id, { active: release, previous, retained, skipped: current.skipped });
  }

  function compare(id: ProviderId, left: string, right: string) {
    return compareProviderVersions(id === "muse" ? left.replace("-R", "-") : left, id === "muse" ? right.replace("-R", "-") : right);
  }

  const latestRelease = (id: ProviderId) => providerReleases(id, releases)[0];

  async function state(id: ProviderId) {
    const latest = latestRelease(id);
    const active = latest && await resolveInstalled(id);
    const current = selection(id);
    const upstream = options.checks?.status(id);
    const candidate = upstream?.candidate;
    const available = (release: ProviderRelease) => !blockedVersion(id, release.version)
      && !current.skipped?.includes(release.version) && (!active || compare(id, release.version, active.version) > 0);
    const newer = candidate && latest && compare(id, candidate.version, latest.version) > 0 ? restore(latest, candidate) : undefined;
    const offered = newer && available(newer) ? newer : latest && available(latest) ? latest : undefined;
    const prior = restore(latest, current.previous);
    const previous = prior && !blockedVersion(id, prior.version) && prior.version !== current.staging?.version
      && prior.version !== active?.version && await installed(prior) ? prior : undefined;
    const stage = progress.get(id);
    return {
      latest, active, offered, previous, updateVersion: active ? offered?.version : undefined,
      update: upstream && { ...upstream.info, ...(offered?.version === candidate?.version && candidate
        ? { notesUrl: candidate.notesUrl, publishedAt: candidate.publishedAt } : {}) },
      installTask: stage ? { stage, failed: false } : current.failed ? { stage: current.failed, failed: true }
        : current.staging ? { stage: "interrupted" as const, failed: true } : undefined,
    };
  }

  return {
    resolveInstalled, latestRelease, state, checks: options.checks,
    async install(release: ProviderRelease, active: ProviderRelease | undefined, install: (stage: (value: InstallStage) => void) => Promise<void>) {
      const id = release.id;
      if (mutating.has(id) || selection(id).staging || blockedVersion(id, release.version)) return;
      const current = selection(id);
      mutating.add(id);
      progress.set(id, "download");
      let staged = false;
      try {
        save(id, { ...current, staging: release, failed: undefined });
        staged = true;
        await install((value) => progress.set(id, value));
        progress.set(id, "activate");
        activate(release, active);
        return true;
      } catch (error) {
        if (!staged) throw error;
        // The journal is written before any work. Leave an unremovable volume marked as staging.
        const failed = progress.get(id);
        const removed = await options.discard?.(release).then(() => true, () => false) ?? true;
        save(id, { ...current, failed, ...(removed ? {} : { staging: release }) });
        return false;
      } finally {
        progress.delete(id);
        mutating.delete(id);
      }
    },
    async rollback(id: ProviderId, version: string) {
      if (mutating.has(id) || selection(id).staging) return false;
      mutating.add(id);
      try {
        const { active, previous } = await state(id);
        if (!previous || version !== previous.version) return false;
        activate(previous, active);
        return true;
      } finally {
        mutating.delete(id);
      }
    },
    async skip(id: ProviderId, version: string) {
      if ((await state(id)).offered?.version !== version || mutating.has(id)) return false;
      const current = selection(id);
      save(id, { ...current, skipped: [...current.skipped ?? [], version] });
      return true;
    },
    async reap() {
      for (const key of Object.keys(store.read().runtimes ?? {})) {
        const id = key as ProviderId;
        if (mutating.has(id) || !options.discard) continue;
        const [template] = providerReleases(id, releases);
        if (!template) continue;
        const current = selection(id);
        mutating.add(id);
        try {
          const staging = restore(template, current.staging);
          if (staging) {
            await options.discard(staging);
            save(id, { ...selection(id), staging: undefined, failed: current.failed ?? "interrupted" });
          }
          for (const { release: coordinates, since } of current.retained ?? []) {
            if (Date.now() - since < 24 * 60 * 60_000 || releases.some((pin) => pin.id === id && pin.version === coordinates.version)) continue;
            const release = restore(template, coordinates)!;
            // Docker refuses removal while any computer still mounts the volume.
            const removed = await options.discard(release).then(() => true, () => false);
            if (removed) {
              const latest = selection(id);
              save(id, { ...latest, retained: latest.retained?.filter((item) => item.release.version !== release.version) });
            }
          }
        } catch {
          // The next pass can retry after the installation container or the engine exits.
        } finally {
          mutating.delete(id);
        }
      }
    },
  };
}

export type ProviderRuntimeCatalog = ReturnType<typeof createProviderRuntimeCatalog>;
