import { ProviderIdSchema, type ProviderId } from "../../../packages/contracts/src/providers.ts";
import blocklist from "../provider-blocklist.json" with { type: "json" };
import { type UpdateStateStore } from "./provider-update-state.ts";
import { createReleaseReader, fetchProviderRelease, hasUpstream, ReleaseRateLimit, sourceProvider, upstreamPinReason } from "./provider-upstream.ts";

const SIX_HOURS = 6 * 60 * 60_000;
const filtered = blocklist as Partial<Record<ProviderId, readonly string[]>>;

export function blockedVersion(id: ProviderId, version: string, versions = filtered): boolean {
  return Boolean(versions[id]?.includes(version) || versions[sourceProvider(id)]?.includes(version));
}

export function createUpdateChecks(store: UpdateStateStore, installed: (id: ProviderId) => Promise<boolean>, fetcher?: typeof fetch, now = Date.now) {
  const reader = createReleaseReader(fetcher, now);
  const pending = new Map<ProviderId, Promise<void>>();
  let controller = new AbortController();
  const enabled = () => store.read().enabled !== false;

  function due(source: ProviderId, triedAt: number, manual: boolean) {
    const last = store.read().checks[source];
    return !last || ((last.retryAt ?? 0) <= triedAt && (manual || last.triedAt + SIX_HOURS <= triedAt));
  }

  function check(id: ProviderId, manual: boolean): Promise<void> | undefined {
    const source = sourceProvider(id);
    if (!enabled() || !hasUpstream(source)) return;
    if (pending.has(source)) return pending.get(source);
    const triedAt = now();
    if (!due(source, triedAt, manual)) return;
    const last = store.read().checks[source];
    const { signal } = controller;
    function save(value: NonNullable<typeof last>) {
      store.write((state) => ({ ...state, checks: { ...state.checks, [source]: value } }));
    }
    const task = Promise.resolve().then(async () => {
      if (signal.aborted) return;
      try {
        let unverified: true | undefined;
        const candidate = await fetchProviderRelease(source, (address, limit) => reader(address, limit, signal),
          () => { unverified = true; });
        if (!signal.aborted) save({ triedAt, checkedAt: now(), candidate, unverified });
      } catch (error) {
        if (signal.aborted) return;
        const retryAt = error instanceof ReleaseRateLimit ? now() + error.retryMs : undefined;
        save({ ...last, triedAt, retryAt, error: true });
      }
    }).finally(() => {
      pending.delete(source);
      if (signal.aborted && enabled()) {
        if (manual) void check(source, true)?.catch(() => {});
        else void schedule();
      }
    });
    pending.set(source, task);
    return task;
  }

  async function schedule(): Promise<void> {
    if (!enabled()) return;
    const { signal } = controller;
    await Promise.allSettled(ProviderIdSchema.options.map(async (source) => {
      if (source !== sourceProvider(source) || !hasUpstream(source) || pending.has(source) || !due(source, now(), false)) return;
      for (const id of ProviderIdSchema.options) {
        if (signal.aborted) return;
        if (sourceProvider(id) === source && await installed(id)) {
          if (!signal.aborted) await check(source, false);
          return;
        }
      }
    }));
  }

  return {
    enabled, schedule,
    check: (id: ProviderId) => check(id, true),
    configure(enabled: boolean) {
      store.write((state) => ({ ...state, enabled }));
      if (enabled) {
        if (controller.signal.aborted) controller = new AbortController();
        void schedule();
      } else {
        controller.abort();
      }
    },
    status(id: ProviderId) {
      const source = sourceProvider(id);
      const last = store.read().checks[source];
      const candidate = last?.candidate;
      const reason = upstreamPinReason(id);
      return {
        candidate: enabled() && candidate && !blockedVersion(id, candidate.version) ? candidate : undefined,
        info: {
          ...(reason ? { reason } : {}),
          checking: pending.has(source),
          ...(last?.checkedAt === undefined ? {} : { checkedAt: last.checkedAt }),
          ...(last?.error ? { failed: true as const } : {}),
          ...(last?.unverified ? { unverified: true as const } : {}),
        },
      };
    },
  };
}

export type ProviderUpdateChecks = ReturnType<typeof createUpdateChecks>;
