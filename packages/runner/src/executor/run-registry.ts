import type { BaseEvent } from "@ag-ui/core";
import { type Db, loadRunEventsThrough } from "@ownbot/db";
import { storedWireEvent } from "../agui/event-log.ts";
import { env } from "../env.ts";
import { logEvent } from "../logging/logger.ts";
import type { RunEventPipeline } from "./event-pipeline.ts";

/**
 * Why a run's signal was aborted (its AbortSignal.reason): the owner stopped it (the run ends
 * cancelled), it reached a run limit (failed "timeout"), or the server is shutting down
 * (failed "interrupted").
 */
export type StopReason = "stop" | "timeout" | "idle_timeout" | "shutdown";

/** A run as the executor plays it: its pipeline is live as soon as it is returned. */
export interface PlayedRun {
  pipeline: RunEventPipeline;
  /** Settles once the run's terminal is written (or could not be); never rejects. */
  done: Promise<void>;
  /** Asks the run to take steerable messages of its thread into its turn (CLI runs only). */
  steer?: () => void;
}

export interface StartRunSpec {
  threadId: string;
  runId: string;
  userId: string;
  /** Starts playing the run on `signal` (aborted with a StopReason); called once, synchronously. */
  play: (signal: AbortSignal) => PlayedRun;
}

/** A listener on a running run: its frames from RUN_STARTED, then live, until the run ends. */
export interface RunAttachment {
  runId: string;
  /** Ends after the run's last frame, or early when the listener falls too far behind. Returning detaches. */
  frames: AsyncIterableIterator<BaseEvent>;
  /** Settles once the run is over. */
  done: Promise<void>;
}

interface ActiveRun {
  runId: string;
  threadId: string;
  userId: string;
  abort: AbortController;
  stopTotalClock: () => void;
  stopIdleClock: () => void;
  pipeline: RunEventPipeline;
  done: Promise<void>;
  attachments: Set<Attachment>;
  steer?: () => void;
}

/** How many live frames a listener may have unread before it is dropped. */
const DEFAULT_LISTENER_QUEUE_MAX = 10_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Split durations that exceed the range of a Node timer. */
function deadlineTimer(durationMs: number, expire: () => void): () => void {
  const deadline = performance.now() + durationMs;
  let timer: ReturnType<typeof setTimeout>;
  const arm = (remaining: number) => {
    timer = remaining <= MAX_TIMER_MS
      ? setTimeout(expire, remaining)
      : setTimeout(() => arm(Math.max(0, deadline - performance.now())), MAX_TIMER_MS);
  };
  arm(durationMs);
  return () => clearTimeout(timer);
}

/**
 * Tracks runs in this process, one per thread. Requests attach to a run and detach when their
 * streams close independently of the run. Attachments are local to this process,
 * while the database prevents a second running run on the same thread.
 */
export class RunRegistry {
  private readonly runs = new Map<string, ActiveRun>();
  private readonly listenerQueueMax: number;
  private readonly maxDurationMs: number;
  private readonly idleTimeoutMs: number;
  private shuttingDown = false;

  constructor(private readonly options: { db: Db; listenerQueueMax?: number; maxDurationMs?: number; idleTimeoutMs?: number }) {
    this.listenerQueueMax = options.listenerQueueMax ?? DEFAULT_LISTENER_QUEUE_MAX;
    this.maxDurationMs = options.maxDurationMs ?? env.runLimits.maxDurationMs;
    this.idleTimeoutMs = options.idleTimeoutMs ?? env.runLimits.idleTimeoutMs;
  }

  /** Plays a run beginRun created; the run is attachable once this returns. */
  start(spec: StartRunSpec): Promise<void> {
    if (this.runs.has(spec.threadId)) throw new Error(`thread ${spec.threadId} already has a run in this process`);
    const abort = new AbortController();
    // A run begun while the server shuts down is stopped at once: it fails "interrupted".
    if (this.shuttingDown) abort.abort("shutdown" satisfies StopReason);
    const played = spec.play(abort.signal);
    let stopIdleTimer: (() => void) | undefined;
    let remainingIdle = this.idleTimeoutMs;
    let idleStartedAt = 0;
    const refreshIdle = (waitingForPerson: boolean, progressed: boolean) => {
      const now = performance.now();
      if (progressed) remainingIdle = this.idleTimeoutMs;
      else if (stopIdleTimer) remainingIdle = Math.max(0, remainingIdle - (now - idleStartedAt));
      stopIdleTimer?.();
      stopIdleTimer = undefined;
      if (!waitingForPerson && !abort.signal.aborted) {
        idleStartedAt = now;
        stopIdleTimer = deadlineTimer(remainingIdle, () => abort.abort("idle_timeout" satisfies StopReason));
      }
    };
    const detachActivity = played.pipeline.watchActivity(refreshIdle);
    const entry: ActiveRun = {
      // A client may send an upper-case run id; URLs name it in lower case (as Postgres returns uuids).
      runId: spec.runId.toLowerCase(),
      threadId: spec.threadId,
      userId: spec.userId,
      abort,
      stopTotalClock: deadlineTimer(this.maxDurationMs, () => abort.abort("timeout" satisfies StopReason)),
      stopIdleClock: () => { stopIdleTimer?.(); detachActivity(); },
      pipeline: played.pipeline,
      done: played.done.then(
        () => this.finish(entry),
        (error: unknown) => {
          // A write failed before the run's own failure handling took over: the run stays running
          // in the database until the startup sweep (as before runs played apart from requests).
          logEvent({
            event: "run.play_failed",
            threadId: spec.threadId,
            runId: spec.runId,
            errorName: error instanceof Error ? error.name : "Error",
          });
          this.finish(entry);
        },
      ),
      attachments: new Set(),
      ...(played.steer ? { steer: played.steer } : {}),
    };
    this.runs.set(spec.threadId, entry);
    return entry.done;
  }

  /**
   * Attaches to the user's running run of the thread; null when there is none. Synchronous: the
   * run's frames are stored rows up to the pipeline's last seq, then the frames not written yet,
   * then live frames, each once.
   */
  attach(threadId: string, userId: string): RunAttachment | null {
    const entry = this.runs.get(threadId);
    if (!entry || entry.userId !== userId) return null;
    const attachment = new Attachment(entry, this.options.db, this.listenerQueueMax);
    entry.attachments.add(attachment);
    return { runId: entry.runId, frames: attachment, done: entry.done };
  }

  isRunning(threadId: string): boolean {
    return this.runs.has(threadId);
  }

  latestPreviews({ threadId, runId, userId }: { threadId: string; runId: string; userId: string }) {
    const entry = this.runs.get(threadId);
    return entry?.userId === userId && entry.runId === runId ? entry.pipeline.latestPreviews() : [];
  }

  /** The id of the user's run playing on the thread; null when none. */
  activeRunId(threadId: string, userId: string): string | null {
    const entry = this.runs.get(threadId);
    return entry && entry.userId === userId ? entry.runId : null;
  }

  /**
   * Aborts the run `runId` of the thread when it plays here; writes nothing (the run writes its own
   * terminal). Again on a run already stopping: "stopping", nothing more happens.
   */
  stop(input: { threadId: string; runId: string; reason: StopReason }): "stopping" | "not_running" {
    const entry = this.runs.get(input.threadId);
    if (!entry || entry.runId !== input.runId.toLowerCase()) return "not_running";
    entry.abort.abort(input.reason);
    return "stopping";
  }

  /** Tells the thread's run here that steerable messages may have arrived; nothing when none plays. */
  steer(threadId: string): void {
    this.runs.get(threadId)?.steer?.();
  }

  /** Waits until no run plays here (tests). */
  async drain(): Promise<void> {
    while (this.runs.size > 0) await Promise.all([...this.runs.values()].map((entry) => entry.done));
  }

  /**
   * Stops every run with reason "shutdown" (each writes its own terminal, failed "interrupted", with
   * its pending frames), and any run begun from now on; resolves once none plays or after `graceMs`.
   * A run that did not end by then stays running in the database until the startup sweep.
   */
  async shutdown(graceMs: number): Promise<void> {
    this.shuttingDown = true;
    for (const entry of this.runs.values()) entry.abort.abort("shutdown" satisfies StopReason);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => (timer = setTimeout(resolve, graceMs)));
    await Promise.race([this.drain(), grace]);
    clearTimeout(timer);
  }

  private finish(entry: ActiveRun): void {
    entry.stopTotalClock();
    entry.stopIdleClock();
    if (this.runs.get(entry.threadId) === entry) this.runs.delete(entry.threadId);
    for (const attachment of entry.attachments) attachment.runEnded();
    entry.attachments.clear();
  }
}

const finished: IteratorReturnResult<undefined> = { done: true, value: undefined };

/** One listener's view of a run; see RunRegistry.attach. */
class Attachment implements AsyncIterableIterator<BaseEvent> {
  private readonly lastSeq: number;
  private tail: BaseEvent[] | null;
  private readonly live: BaseEvent[] = [];
  private stored: BaseEvent[] | null = null;
  private ended = false;
  private closed = false;
  private wake: (() => void) | null = null;
  private readonly detach: () => void;

  constructor(
    private readonly run: ActiveRun,
    private readonly db: Db,
    private readonly queueMax: number,
  ) {
    const snapshot = run.pipeline.attach((frame) => this.push(frame));
    this.lastSeq = snapshot.lastSeq;
    this.tail = snapshot.tail;
    this.detach = snapshot.detach;
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  async next(): Promise<IteratorResult<BaseEvent>> {
    if (this.closed) return finished;
    if (this.stored === null) {
      try {
        this.stored = await this.readStored();
      } catch (error) {
        logEvent({
          event: "run.attach_failed",
          threadId: this.run.threadId,
          runId: this.run.runId,
          errorName: error instanceof Error ? error.name : "Error",
        });
        this.close();
        return finished;
      }
    }
    for (;;) {
      if (this.closed) return finished;
      const frame = this.stored.shift() ?? this.tail?.shift() ?? this.live.shift();
      if (frame) return { done: false, value: frame };
      if (this.ended) {
        this.close();
        return finished;
      }
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  async return(): Promise<IteratorResult<BaseEvent>> {
    this.close();
    return finished;
  }

  /** The run is over: every frame of it was pushed already. */
  runEnded(): void {
    this.ended = true;
    this.wakeReader();
  }

  private async readStored(): Promise<BaseEvent[]> {
    if (this.lastSeq === 0) return [];
    const rows = await loadRunEventsThrough(this.db, {
      threadId: this.run.threadId,
      userId: this.run.userId,
      runId: this.run.runId,
      maxSeq: this.lastSeq,
    });
    return rows.flatMap((row) => storedWireEvent(row) ?? []);
  }

  private push(frame: BaseEvent): void {
    if (this.closed) return;
    if (this.live.length >= this.queueMax) {
      // Too far behind: the stream ends; the client attaches again to catch up.
      logEvent({ event: "run.listener_dropped", threadId: this.run.threadId, runId: this.run.runId });
      this.close();
      return;
    }
    this.live.push(frame);
    this.wakeReader();
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    this.run.attachments.delete(this);
    this.stored = [];
    this.tail = null;
    this.live.length = 0;
    this.wakeReader();
  }

  private wakeReader(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }
}
