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

test("a reply shown again counts from the run's start on the host, never ahead of this device", () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const receivers = new Map<string, (draft: LiveDraft) => void>();
  const store = createGroupLiveReplies(({ runId }, _signal, publish) => receivers.set(runId, publish));
  try {
    const started = (runId: string) => store.getSnapshot().find(({ target: reply }) => reply.runId === runId)?.startedAt;
    store.update([{ ...target("a"), runStartedAt: 60_000 }, { ...target("b"), runStartedAt: 130_000 }, target("c")]);
    for (const receive of receivers.values()) receive(working);
    expect([started("a"), started("b"), started("c")]).toEqual([60_000, 100_000, 100_000]);

    // A run the task list did not date yet moves back to the host's earlier start once it does.
    vi.setSystemTime(105_000);
    store.update([{ ...target("a"), runStartedAt: 60_000 }, { ...target("b"), runStartedAt: 130_000 }, { ...target("c"), runStartedAt: 90_000 }]);
    expect([started("a"), started("b"), started("c")]).toEqual([60_000, 100_000, 90_000]);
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
