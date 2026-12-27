import { expect, test, vi } from "vitest";
import { createGroupLiveReplies, groupReplyStatus } from "./group-live-replies.ts";
import type { LiveDraft } from "./live-draft.ts";
import { RUN_DONE_MS } from "./run-completion.ts";

const target = (runId: string) => ({ id: runId, runId, recipientBotId: runId, executionThreadId: runId, waitingForPerson: false });
const working: LiveDraft = { text: "", plan: null, status: { motion: "working", label: "Running a command" }, visible: true, finished: false };
const done: LiveDraft = { ...working, status: { motion: "done", label: "Done" }, finished: true };

test("waits for the retiring stream at capacity and plays its completion once", () => {
  vi.useFakeTimers();
  const streams = new Map<string, { signal: AbortSignal; publish: (draft: LiveDraft) => void }>();
  const store = createGroupLiveReplies(({ runId }, signal, publish) => streams.set(runId, { signal, publish }));
  try {
    const [a, b, c, d] = [target("a"), target("b"), target("c"), target("d")];
    store.update([a, b, c]);
    const first = streams.get(a.runId)!;
    store.update([b, c, d]);
    expect(first.signal.aborted).toBe(false);
    expect(streams.has(d.runId)).toBe(false);
    first.publish(done);
    expect(first.signal.aborted).toBe(true);
    expect(streams.has(d.runId)).toBe(true);
    expect(store.getSnapshot()[0]?.draft.status?.motion).toBe("done");
    vi.advanceTimersByTime(RUN_DONE_MS);
    expect(store.getSnapshot()).toEqual([]);

    streams.get(d.runId)!.publish(done);
    store.update([a, b, c]);
    expect(streams.get(a.runId)).not.toBe(first);
    streams.get(a.runId)!.publish(done);
    expect(store.getSnapshot().map(({ target: replyTarget }) => replyTarget.runId)).toEqual([d.runId]);
  } finally {
    store.reset();
    vi.useRealTimers();
  }
});

test("reflects the task's live approval state without restarting its stream", () => {
  let receive!: (draft: LiveDraft) => void;
  const stream = vi.fn((_target, _signal, publish: (draft: LiveDraft) => void) => { receive = publish; });
  const store = createGroupLiveReplies(stream);
  const run = target("a");
  store.update([run]);
  receive(working);
  store.update([{ ...run, waitingForPerson: true }]);
  expect(groupReplyStatus(store.getSnapshot()[0]!)).toEqual({ motion: "waiting", label: "Waiting for you" });
  store.update([run]);
  expect(groupReplyStatus(store.getSnapshot()[0]!)).toEqual(working.status);
  expect(stream).toHaveBeenCalledTimes(1);
  store.reset();
});
