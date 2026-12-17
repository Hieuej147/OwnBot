import { runHttpRequest, transformHttpEventStream, type BaseEvent } from "@ag-ui/client";
import { useEffect, useState } from "react";
import type { Subscription } from "rxjs";
import { liveDraft, type LiveDraft } from "@ownbot/client-core";
import { resumeHistory } from "../../api/threads";

/**
 * Streams one member's running reply from its execution thread, folded into the draft the group
 * shows until the answer is posted. The stream replays the run from its start, so a reload shows
 * what was already written. A stream that cannot open leaves the draft empty: the working line stays.
 */
export function useLiveDraft(threadId: string, runId: string, open: typeof resumeHistory = resumeHistory): LiveDraft | null {
  const [draft, setDraft] = useState<LiveDraft | null>(null);
  useEffect(() => {
    setDraft(null);
    const abort = new AbortController();
    const events: BaseEvent[] = [];
    let frame = 0;
    let subscription: Subscription | undefined;
    // One render per animation frame however fast deltas arrive.
    const flush = () => { frame = 0; setDraft(liveDraft(events)); };
    const queue = () => { if (!frame) frame = requestAnimationFrame(flush); };
    open(threadId, 1, runId, abort.signal).then((response) => {
      if (abort.signal.aborted || !response.ok || !response.body) return;
      subscription = transformHttpEventStream(runHttpRequest(async () => response)).subscribe({
        next: (event) => { events.push(event); queue(); },
        error: () => undefined,
      });
    }, () => undefined);
    return () => {
      abort.abort();
      subscription?.unsubscribe();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [threadId, runId, open]);
  return draft;
}
