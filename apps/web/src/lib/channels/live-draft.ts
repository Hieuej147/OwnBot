import { runHttpRequest, transformHttpEventStream, type BaseEvent } from "@ag-ui/client";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { Subscription } from "rxjs";
import { createGroupLiveReplies, liveDraft, type LiveDraftTarget } from "@ownbot/client-core";
import { resumeHistory } from "../../api/threads";

/**
 * Streams one member's running reply from its execution thread, folded into the draft the group
 * shows until the answer is posted. The stream replays the run from its start, so a reload shows
 * what was already written. A stream that cannot open leaves the draft empty: the working line stays.
 */
export function useGroupLiveReplies(targets: readonly LiveDraftTarget[]) {
  const [store] = useState(() => createGroupLiveReplies(({ executionThreadId, runId }, signal, publish) => {
    const events: BaseEvent[] = [];
    let frame = 0;
    let subscription: Subscription | undefined;
    // One render per animation frame however fast deltas arrive.
    const flush = () => { frame = 0; publish(liveDraft(events)); };
    const queue = () => { if (!frame) frame = requestAnimationFrame(flush); };
    resumeHistory(executionThreadId, 1, runId, signal).then((response) => {
      if (signal.aborted || !response.ok || !response.body) return;
      subscription = transformHttpEventStream(runHttpRequest(async () => response)).subscribe({
        next: (event) => { events.push(event); queue(); },
        error: () => undefined,
      });
    }, () => undefined);
    signal.addEventListener("abort", () => {
      subscription?.unsubscribe();
      if (frame) cancelAnimationFrame(frame);
    }, { once: true });
  }));
  useEffect(() => store.reset, [store]);
  useEffect(() => store.update(targets), [store, targets]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
