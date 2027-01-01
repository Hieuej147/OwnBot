import { describe, expect, test } from "vitest";
import { createLiveRunLog, type LiveRun, type LiveRunStore } from "./live-run";

const threadId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000003";
const otherRunId = "00000000-0000-4000-8000-000000000004";

function memoryStore(initial?: LiveRun) {
  let saved = initial;
  const writes: LiveRun[] = [];
  const store: LiveRunStore = {
    peek: () => saved,
    write: (_id, run) => { saved = run; writes.push(run); },
    remove: () => { saved = undefined; },
  };
  return { store, writes, saved: () => saved };
}

function manualTimers() {
  const waiting = new Set<() => void>();
  return {
    timers: { set: (run: () => void) => { waiting.add(run); return run; }, clear: (timer: unknown) => { waiting.delete(timer as () => void); } },
    fire: () => { const due = [...waiting]; waiting.clear(); due.forEach((run) => run()); },
    pending: () => waiting.size,
  };
}

const frame = (seq: number, event: Record<string, unknown>) => ({ event: "message", seq, data: JSON.stringify(event) });
const started = frame(5, { type: "RUN_STARTED", threadId, runId });
const opened = frame(6, { type: "TEXT_MESSAGE_START", messageId: "reply", role: "assistant" });
const text = (seq: number, delta: string) => frame(seq, { type: "TEXT_MESSAGE_CONTENT", messageId: "reply", delta });

describe("the stored start of a running reply", () => {
  test("keeps the run from RUN_STARTED and saves once updates settle", () => {
    const { store, writes } = memoryStore();
    const clock = manualTimers();
    const log = createLiveRunLog(store, threadId, clock.timers);
    log.append(runId, started);
    log.append(runId, opened);
    expect(writes).toHaveLength(0);
    expect(clock.pending()).toBe(1);
    clock.fire();
    expect(writes).toEqual([{ runId, startSeq: 5, frames: [started, opened] }]);
  });

  test("folds adjacent deltas of one message into one frame that keeps the later seq", () => {
    const { store } = memoryStore();
    const log = createLiveRunLog(store, threadId, manualTimers().timers);
    for (const next of [started, opened, text(7, "Chào "), text(8, "bạn 🌱"), frame(9, { type: "TEXT_MESSAGE_END", messageId: "reply" })]) {
      log.append(runId, next);
    }
    expect(log.peek()?.frames).toEqual([started, opened, text(8, "Chào bạn 🌱"), frame(9, { type: "TEXT_MESSAGE_END", messageId: "reply" })]);
  });

  test("ignores frames without a seq, of another run, or at or before the last one", () => {
    const { store } = memoryStore();
    const log = createLiveRunLog(store, threadId, manualTimers().timers);
    log.append(runId, started);
    log.append(runId, { event: "message", data: JSON.stringify({ type: "TEXT_MESSAGE_START", messageId: "x", role: "assistant" }) });
    log.append(otherRunId, frame(6, { type: "TEXT_MESSAGE_START", messageId: "x", role: "assistant" }));
    log.append(runId, frame(5, { type: "TEXT_MESSAGE_START", messageId: "x", role: "assistant" }));
    expect(log.peek()?.frames).toEqual([started]);
  });

  test("forgets the run when it ends, and a waiting save does not write it back", () => {
    const { store, saved } = memoryStore();
    const clock = manualTimers();
    const log = createLiveRunLog(store, threadId, clock.timers);
    log.append(runId, started);
    clock.fire();
    log.append(runId, opened);
    log.append(runId, frame(7, { type: "RUN_FINISHED", threadId, runId }));
    clock.fire();
    expect(saved()).toBeUndefined();
    expect(log.peek()).toBeUndefined();
  });

  test("goes on from a stored copy, and flush writes a waiting save at once", () => {
    const { store, writes } = memoryStore({ runId, startSeq: 5, headId: "user", frames: [started, opened] });
    const log = createLiveRunLog(store, threadId, manualTimers().timers);
    log.append(runId, text(7, "Chào"));
    log.flush();
    expect(writes.at(-1)).toEqual({ runId, startSeq: 5, headId: "user", frames: [started, opened, text(7, "Chào")] });
  });

  test("names the history head only for its own run", () => {
    const { store } = memoryStore();
    const log = createLiveRunLog(store, threadId, manualTimers().timers);
    log.append(runId, started);
    log.setHead(otherRunId, "elsewhere");
    expect(log.peek()?.headId).toBeUndefined();
    log.setHead(runId, "user");
    expect(log.peek()?.headId).toBe("user");
  });

  test("a new RUN_STARTED replaces an older run, and drop only removes the named run", () => {
    const { store } = memoryStore();
    const log = createLiveRunLog(store, threadId, manualTimers().timers);
    log.append(otherRunId, frame(2, { type: "RUN_STARTED", threadId, runId: otherRunId }));
    log.append(runId, started);
    log.drop(otherRunId);
    expect(log.peek()?.runId).toBe(runId);
    log.drop(runId);
    expect(log.peek()).toBeUndefined();
  });
});
