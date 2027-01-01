import { EventType, type BaseEvent } from "@ag-ui/core";
import { A2UI_ACTIVITY } from "@ownbot/contracts";
import { isSetupMessage, toAgUiMessage } from "@ownbot/core";
import { ACTOR_REVOKED_CHANNEL, type DatabaseHandle, type Db, getRunForThreadUser, loadEventTailSnapshot, loadThreadEventsAfter, runStartSeq } from "@ownbot/db";
import { storedWireEvent } from "../agui/event-log.ts";
import { branchTo, withoutRuns } from "../executor/run-history.ts";
import { listenForRunPreviews } from "./run-preview-notifications.ts";

export type SubscribeRunEvents = DatabaseHandle["listen"];

const FALLBACK_POLL_MS = 250;
const NOTIFICATION_CATCH_UP_MS = 5_000;
const EVENT_PAGE_SIZE = 500;

/** Subscribe before taking the snapshot; notification delivery is never a cursor or authority. */
export async function createEventTail(input: {
  db: Db; userId: string; threadId: string; runId?: string; after?: number;
  listen?: SubscribeRunEvents; pollMs?: number; authorize?: () => Promise<boolean>; resumeFromCursor?: boolean;
}): Promise<AsyncIterableIterator<BaseEvent>> {
  const scope = { userId: input.userId, threadId: input.threadId };
  const abort = new AbortController();
  let version = 0;
  let wake: (() => void) | undefined;
  const notify = () => { version++; wake?.(); };
  let subscription: { unlisten(): Promise<void> } | undefined;
  let revocations: { unlisten(): Promise<void> } | undefined;
  let previews: { unlisten(): Promise<void> } | undefined;
  const pendingPreviews = new Map<string, BaseEvent>();
  const committedSurfaces = new Set<string>();
  try {
    subscription = await input.listen?.("ownbot_events", (threadId) => { if (threadId === input.threadId) notify(); }, notify);
  } catch {
    // Poll the durable log if the subscription could not be established.
  }
  // A ready listener also wakes the tail on reconnect. Keep a bounded read-back for missed hints.
  const pollMs = input.pollMs ?? (subscription ? NOTIFICATION_CATCH_UP_MS : FALLBACK_POLL_MS);
  let closing: Promise<void> | undefined;
  const cleanup = () => closing ??= (async () => {
    abort.abort();
    wake?.();
    await Promise.all([subscription?.unlisten(), previews?.unlisten(), revocations?.unlisten()]);
  })();
  let target: string | undefined;
  let first: BaseEvent[] = [];
  let replayThrough: number | undefined;
  try {
    if (input.authorize) {
      revocations = await input.listen?.(ACTOR_REVOKED_CHANNEL, (userId) => {
        if (userId === input.userId) { abort.abort(); notify(); }
      }, notify).catch(() => undefined);
    }
    const snapshot = await loadEventTailSnapshot(input.db, { ...input, pageReplay: true });
    target = input.runId ?? snapshot.active?.id;
    if (target && input.listen) {
      previews = await listenForRunPreviews(input.db, input.listen, { ...scope, runId: target }, (frame) => {
        if (abort.signal.aborted || committedSurfaces.has(frame.messageId)) return;
        pendingPreviews.set(frame.messageId, frame);
        notify();
      }).catch(() => undefined);
    }
    if (input.runId === undefined) {
      if (input.after === undefined) {
        const history = withoutRuns(snapshot.rows, snapshot.thread.headMessageId, new Set(target ? [target] : []));
        const messages = branchTo(history.rows, history.headId).flatMap((row) => isSetupMessage(row) ? [] : toAgUiMessage(row) ?? []);
        first = [{ type: EventType.MESSAGES_SNAPSHOT, messages } as BaseEvent];
      } else replayThrough = snapshot.replayThrough;
    }
  } catch (error) { await cleanup(); throw error; }
  // A frame goes out only on an access check made after the page holding it was read and after the
  // consumer took the previous frame. One check covers both, so it is not repeated until either happens.
  let verified = false;
  const mayStream = async () => {
    if (abort.signal.aborted) return false;
    if (input.authorize && !verified) verified = await input.authorize();
    return !abort.signal.aborted && (!input.authorize || verified);
  };
  const source = (async function* () {
    try {
      if (!await mayStream()) return;
      for (const frame of first) {
        if (!await mayStream()) return;
        yield frame;
        verified = false;
      }
      if (input.after !== undefined && replayThrough !== undefined) {
        let afterSeq = input.after;
        while (afterSeq < replayThrough) {
          const rows = await loadThreadEventsAfter(input.db, { ...scope, afterSeq, throughSeq: replayThrough, limit: EVENT_PAGE_SIZE });
          verified = false;
          if (!await mayStream()) return;
          for (const row of rows) {
            if (abort.signal.aborted) return;
            if (row.runId === target) continue;
            const frame = storedWireEvent(row);
            if (!frame) continue;
            if (!await mayStream()) return;
            yield frame;
            verified = false;
          }
          if (rows.length < EVENT_PAGE_SIZE) break;
          afterSeq = rows.at(-1)!.seq;
        }
      }
      if (!target) return;
      // A fresh reducer needs the whole run. A client with a live reducer can resume a
      // named run at its last applied sequence.
      const start = (await runStartSeq(input.db, { ...scope, runId: target })) - 1;
      let cursor = Math.max(start, input.resumeFromCursor && input.runId ? input.after ?? start : start);
      let draining = false;
      for (;;) {
        if (abort.signal.aborted) return;
        const seen = version;
        const rows = await loadThreadEventsAfter(input.db, { ...scope, afterSeq: cursor, limit: EVENT_PAGE_SIZE });
        verified = false;
        if (!await mayStream()) return;
        for (const row of rows) {
          if (abort.signal.aborted) return;
          cursor = row.seq;
          if (row.runId !== target) continue;
          const frame = storedWireEvent(row);
          if (frame?.type === EventType.ACTIVITY_SNAPSHOT && "activityType" in frame && frame.activityType === A2UI_ACTIVITY &&
            "messageId" in frame && typeof frame.messageId === "string") {
            committedSurfaces.add(frame.messageId);
            pendingPreviews.delete(frame.messageId);
          }
          if (frame) {
            // The consumer can pause between frames of one batch; access may end meanwhile.
            if (!await mayStream()) return;
            yield frame;
            verified = false;
          }
          if (row.type === "RUN_FINISHED" || row.type === "RUN_ERROR") return;
        }
        if (rows.length === EVENT_PAGE_SIZE) continue;
        if (draining) return;
        const latest = [...pendingPreviews.values()];
        pendingPreviews.clear();
        for (const frame of latest) {
          if (!await mayStream()) return;
          yield frame;
          verified = false;
        }
        const run = await getRunForThreadUser(input.db, { ...scope, runId: target });
        if (!run || !["queued", "leased", "running"].includes(run.status)) {
          // A terminal can commit between reading rows and reading status. Drain every remaining page.
          draining = true;
          continue;
        }
        if (seen !== version) continue;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, pollMs);
          function done() { clearTimeout(timer); wake = undefined; resolve(); }
          wake = done;
          if (abort.signal.aborted || seen !== version) done();
        });
      }
    } finally { await cleanup(); }
  })();
  const iterator: AsyncIterableIterator<BaseEvent> = {
    [Symbol.asyncIterator]: () => iterator,
    next: () => source.next(),
    async return() { await cleanup(); return source.return(); },
  };
  return iterator;
}
