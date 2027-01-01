import type { ThreadPage, ThreadRecord } from "@ownbot/contracts";

const MAX_AGE_MS = 24 * 60 * 60 * 1_000;
export type ChatPages = { pages: ThreadPage[]; pageParams: (string | undefined)[] };

function validWatermark(since: string | undefined, now: number): since is string {
  const time = since ? Date.parse(since) : NaN;
  return Number.isFinite(time) && Math.abs(now - time) <= MAX_AGE_MS;
}

/** Drain all delta pages against the same lower bound before committing the first page's watermark. */
export async function catchUpChatPages(load: (signal: AbortSignal, cursor: string | undefined, since: string) => Promise<ThreadPage>,
  signal: AbortSignal, since: string | undefined,
  apply: (changes: ReadonlyMap<string, ThreadRecord>, syncedAt: string, since: string) => Promise<void>, fallback: () => Promise<void>,
  { now = Date.now(), maxPages = Infinity } = {}) {
  if (signal.aborted) return;
  if (validWatermark(since, now)) {
    try {
      const rows = new Map<string, ThreadRecord>();
      const cursors = new Set<string>();
      let next: string | null = null;
      let syncedAt: string | undefined;
      for (let index = 0; ; index++) {
        if (index === maxPages) throw new Error("Chat delta exceeds the page limit.");
        const page = await load(signal, next ?? undefined, since);
        if (signal.aborted) return;
        if (!page.syncedAt || !(Date.parse(page.syncedAt) >= Date.parse(since))) throw new Error("Invalid chat sync time.");
        syncedAt ??= page.syncedAt;
        for (const thread of page.threads) rows.set(thread.id, thread);
        next = page.nextCursor;
        if (next && cursors.has(next)) throw new Error("Repeated chat sync cursor.");
        if (!next) break;
        cursors.add(next);
      }
      if (!syncedAt) throw new Error("Missing chat sync time.");
      await apply(rows, syncedAt, since);
      return;
    } catch { /* An incomplete delta cannot advance the watermark. */ }
  }
  if (!signal.aborted) await fallback();
}

export function mergeChatPages(data: ChatPages, rows: ReadonlyMap<string, ThreadRecord>, syncedAt: string): ChatPages {
  const additions = Array.from(rows.values()).filter((thread) => !thread.archivedAt);
  return { ...data, pages: data.pages.map((page, index) => {
    const existing = rows.size ? page.threads.filter(({ id }) => !rows.has(id)) : page.threads;
    return index === 0 ? { ...page, syncedAt, threads: additions.length ? [...additions, ...existing] : existing }
      : existing.length === page.threads.length ? page : { ...page, threads: existing };
  }) };
}


export function orderedChats(threads: readonly ThreadRecord[]) {
  const seen = new Set<string>();
  return threads.filter((thread) => {
    if (thread.archivedAt || seen.has(thread.id)) return false;
    seen.add(thread.id);
    return true;
  }).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id));
}
