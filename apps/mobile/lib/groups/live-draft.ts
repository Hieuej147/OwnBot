import type { BaseEvent } from "@ag-ui/client";
import { createGroupLiveReplies, liveDraft, threadReplayPath, type LiveDraft, type LiveDraftTarget } from "@ownbot/client-core";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { readSse } from "../api/sse";
import { animationFrame, type ScheduleFrame } from "../chat/run-stream";
import { useSession } from "../session/session";

/** Folds a run's event stream into drafts, at most one per frame however fast deltas arrive. */
export async function readLiveDraft(response: Response, signal: AbortSignal, publish: (draft: LiveDraft) => void,
  schedule: ScheduleFrame = animationFrame): Promise<void> {
  const events: BaseEvent[] = [];
  let cancel: (() => void) | undefined;
  const flush = () => { cancel = undefined; if (!signal.aborted) publish(liveDraft(events)); };
  signal.addEventListener("abort", () => cancel?.(), { once: true });
  for await (const { data } of readSse(response, signal)) {
    const event: unknown = JSON.parse(data);
    if (!event || typeof event !== "object" || typeof (event as { type?: unknown }).type !== "string") continue;
    events.push(event as BaseEvent);
    cancel ??= schedule(flush);
  }
}

/**
 * Streams one member's running reply from its execution thread, folded into the draft the group shows until
 * the answer is posted. The stream replays the run from its start, so opening the group shows what was already
 * written. A stream that cannot open leaves the draft empty: the working line stays.
 */
export function useGroupLiveReplies(targets: readonly LiveDraftTarget[]) {
  const { request, foreground } = useSession();
  const store = useMemo(() => createGroupLiveReplies(({ executionThreadId, runId }, lifetime, publish) => {
    if (!foreground || foreground.aborted) return;
    const signal = AbortSignal.any([lifetime, foreground]);
    void request(threadReplayPath(executionThreadId, 1, runId), { signal, headers: { Accept: "text/event-stream" } })
      .then((response) => readLiveDraft(response, signal, publish))
      .catch(() => undefined);
  }), [request, foreground]);
  useEffect(() => store.reset, [store]);
  useEffect(() => store.update(targets), [store, targets]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
