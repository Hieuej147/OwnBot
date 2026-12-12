import { EventType, type BaseEvent } from "@ag-ui/core";
import { A2UI_ACTIVITY } from "@ownbot/contracts";
import { isSetupMessage, toAgUiMessage } from "@ownbot/core";
import { ACTOR_REVOKED_CHANNEL, type DatabaseHandle, type Db, getRunForThreadUser, loadEventTailSnapshot, loadThreadEventsAfter, runStartSeq } from "@ownbot/db";
import { storedWireEvent } from "../agui/event-log.ts";
import { branchTo, withoutRuns } from "../executor/run-history.ts";
import { listenForRunPreviews } from "./run-preview-notifications.ts";

export type SubscribeRunEvents = DatabaseHandle["listen"];

/** Subscribe before taking the snapshot; notification delivery is never a cursor or authority. */
export async function createEventTail(input: {
  db: Db; userId: string; threadId: string; runId?: string; after?: number;
  listen?: SubscribeRunEvents; pollMs?: number; authorize?: () => Promise<boolean>;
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
    // The polling path reads the same durable log, including after a listener disconnects.
  }
  let closing: Promise<void> | undefined;
  const cleanup = () => closing ??= (async () => {
    abort.abort();
    wake?.();
    await Promise.all([subscription?.unlisten(), previews?.unlisten(), revocations?.unlisten()]);
  })();
  let target: string | undefined;
  let first: BaseEvent[] = [];
  try {
    if (input.authorize) {
      revocations = await input.listen?.(ACTOR_REVOKED_CHANNEL, (userId) => {
        if (userId === input.userId) { abort.abort(); notify(); }
      }, notify).catch(() => undefined);
    }
    const snapshot = await loadEventTailSnapshot(input.db, input);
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
      } else {
        first = snapshot.events.filter((row) => row.runId !== target).flatMap((row) => storedWireEvent(row) ?? []);
      }
    }
  } catch (error) { await cleanup(); throw error; }
  const mayStream = async () => !abort.signal.aborted && (!input.authorize || await input.authorize()) && !abort.signal.aborted;
  const source = (async function* () {
    try {
      if (!await mayStream()) return;
      for (const frame of first) {
        if (input.authorize ? !await mayStream() : abort.signal.aborted) return;
        yield frame;
      }
      if (!target) return;
      // The cursor filters the prefix from older runs. Replay the target from its start so a
      // reconnect can fold deltas, open tool calls and reasoning from the same base as a live run.
      let cursor = (await runStartSeq(input.db, { ...scope, runId: target })) - 1;
      for (;;) {
        if (!await mayStream()) return;
        const seen = version;
        const rows = await loadThreadEventsAfter(input.db, { ...scope, afterSeq: cursor });
        if (input.authorize && !await mayStream()) return;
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
            if (input.authorize && !await mayStream()) return;
            yield frame;
          }
          if (row.type === "RUN_FINISHED" || row.type === "RUN_ERROR") return;
        }
        const latest = [...pendingPreviews.values()];
        pendingPreviews.clear();
        for (const frame of latest) {
          if (input.authorize ? !await mayStream() : abort.signal.aborted) return;
          yield frame;
        }
        const run = await getRunForThreadUser(input.db, { ...scope, runId: target });
        if (!run || !["queued", "leased", "running"].includes(run.status)) {
          // A terminal can commit between reading rows and reading status. Read once more.
          const last = await loadThreadEventsAfter(input.db, { ...scope, afterSeq: cursor });
          if (input.authorize && !await mayStream()) return;
          for (const row of last) {
            if (abort.signal.aborted) return;
            if (row.runId !== target) continue;
            const frame = storedWireEvent(row);
            if (!frame) continue;
            if (input.authorize && !await mayStream()) return;
            yield frame;
          }
          return;
        }
        if (seen !== version) continue;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, input.pollMs ?? 250);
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
