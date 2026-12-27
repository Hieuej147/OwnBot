import { EventType, type BaseEvent } from "@ag-ui/core";
import { A2UI_ACTIVITY, type RichUiPreview } from "@ownbot/contracts";
import { type Frame, classifyFrame, coalesceDeltas } from "@ownbot/core";
import { toWireEvent } from "../agui/event-log.ts";
import { richUiPreviewFrame } from "./rich-ui-preview.ts";

/** How a run's frames are batched into the event log (env EVENT_*). */
export interface EventPipelineConfig {
  /** A batch is written this long after its first frame; 0 writes batches only with a boundary. */
  checkpointMs: number;
  /** A batch is written once its frames reach this many bytes (JSON, UTF-8)... */
  batchMaxBytes: number;
  /** ...or this many frames. */
  batchMaxFrames: number;
}

/** Why the pipeline stopped writing: a checkpoint write failed, or the run was no longer running. */
export type PipelineHalt = { reason: "error"; error: unknown } | { reason: "fenced" };

/** A stored events row as a write returns it. */
export interface StoredRow {
  seq: number;
  type: string;
  payload: unknown;
}

/** Rows a boundary write stored, in seq order (sent to listeners as stored), or "fenced": nothing was written. */
export type BoundaryWrite = (pending: Frame[]) => Promise<readonly StoredRow[] | "fenced">;

/** Receives the frames of the run as they are sent. */
export type FrameListener = (frame: BaseEvent) => void;

/**
 * What a listener attached mid-run needs to see the whole run once: the run's
 * stored rows up to `lastSeq`, then `tail`, then the frames sent to the listener.
 */
export interface PipelineAttachment {
  /** Every frame of the run written so far is stored at a seq <= lastSeq; 0 when nothing is. */
  lastSeq: number;
  /** Frames sent but not written yet (being written, or pending), in send order, as sent. */
  tail: BaseEvent[];
  /** Stops sending frames to the listener. */
  detach: () => void;
}

export interface RunEventPipelineOptions {
  config: EventPipelineConfig;
  /**
   * Writes a checkpoint batch (coalesced): the highest seq it stored, or "fenced" when the run was
   * not running and nothing was written.
   */
  writeBatch: (frames: Frame[]) => Promise<{ lastSeq: number } | "fenced">;
  /** Called once when a checkpoint write fails or is fenced: the producer must stop. */
  onHalt: (halt: PipelineHalt) => void;
  onPreview?: (content: RichUiPreview) => void;
}

/** U+0000 cannot be stored in jsonb; it is sent and stored as U+FFFD instead. */
function withoutNul(value: unknown): unknown {
  if (typeof value === "string") return value.includes("\u0000") ? value.replaceAll("\u0000", "�") : value;
  if (Array.isArray(value)) return value.map(withoutNul);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [withoutNul(key), withoutNul(field)]));
  }
  return value;
}

/**
 * A frame sent before it is stored (delta or other) with U+0000 replaced by U+FFFD in every
 * string (keys included), so the log stores exactly what was sent; a boundary frame as is (it is
 * sent from its stored row).
 */
export function sanitizeStreamed<T extends BaseEvent>(frame: T): T {
  return classifyFrame(frame.type) === "boundary" ? frame : (withoutNul(frame) as T);
}

const frameBytes = (frame: BaseEvent): number => Buffer.byteLength(JSON.stringify(frame));

/**
 * The event pipeline of one run. Delta and other frames are sent at once and
 * wait in `pending`; pending is written as one coalesced batch at the checkpoint (EVENT_CHECKPOINT_MS
 * after its first frame; no timer while it is empty), when it reaches a cap, or ahead of the next
 * boundary in the boundary's own transaction. Boundary frames are sent after their commit, as stored.
 * Every write of the run goes through one chain, in order. The caller calls emit/commit one at a time.
 * Frames go to the attached listeners; a listener attached mid-run gets what came before from
 * `attach` (seq of the last write, frames not written yet).
 */
export class RunEventPipeline {
  private pending: Frame[] = [];
  private pendingBytes = 0;
  /** Batches taken from `pending` whose write has not returned yet, in write order. */
  private inFlight: Frame[][] = [];
  /** The highest seq the run's writes stored. */
  private lastSeq = 0;
  /** How many frames at the front of `pending` were restored from failed writes. */
  private restoredFrames = 0;
  private readonly listeners = new Set<FrameListener>();
  private activity?: (waitingForPerson: boolean, progressed: boolean) => void;
  private idleHolds = 0;
  private readonly previews = new Map<string, RichUiPreview>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The run's writes, in order; never rejects. */
  private writes: Promise<void> = Promise.resolve();
  private haltedBy: PipelineHalt | null = null;
  private closed = false;

  constructor(private readonly options: RunEventPipelineOptions) {}

  watchActivity(listener: (waitingForPerson: boolean, progressed: boolean) => void): () => void {
    this.activity = listener;
    this.noteActivity();
    return () => { this.activity = undefined; };
  }

  noteActivity(): void {
    this.activity?.(this.idleHolds > 0, true);
  }

  /** Marks a host-owned interaction. Concurrent interactions keep idle suspended until all settle. */
  waitForPerson(): () => void {
    return this.suspendIdle();
  }

  suspendIdle(): () => void {
    this.idleHolds += 1;
    this.activity?.(true, false);
    return () => {
      this.idleHolds -= 1;
      this.activity?.(this.idleHolds > 0, false);
    };
  }

  get halted(): PipelineHalt | null {
    return this.haltedBy;
  }

  get committedThrough(): number {
    return this.lastSeq;
  }

  /**
   * Adds a listener, synchronously with a snapshot of what it missed: the run is the stored rows
   * with seq <= lastSeq, then `tail`, then every frame sent to the listener, each frame exactly
   * once. A write updates lastSeq and leaves the in-flight batches in the same continuation, and
   * written batch frames are never sent again, so no frame falls between or appears in two parts.
   */
  attach(listener: FrameListener): PipelineAttachment {
    // Frames in the order they were taken: a restored batch was taken before every batch still in flight.
    const at = this.restoredFrames;
    const unwritten = [...this.pending.slice(0, at), ...this.inFlight.flat(), ...this.pending.slice(at)];
    const tail: BaseEvent[] = [];
    for (const frame of unwritten) {
      const wire = toWireEvent({ type: frame.type, payload: frame });
      if (wire) tail.push(wire);
    }
    this.listeners.add(listener);
    return { lastSeq: this.lastSeq, tail: [...tail, ...[...this.previews.values()].map(richUiPreviewFrame)], detach: () => this.listeners.delete(listener) };
  }

  latestPreviews(): readonly RichUiPreview[] {
    return [...this.previews.values()];
  }

  /** The transient stream bypasses coalescing, checkpointing and projection. */
  preview(content: RichUiPreview): void {
    if (this.closed) return;
    if (content.status === "removed") {
      if (!this.previews.delete(content.surfaceId)) return;
    } else {
      if (this.haltedBy) return;
      this.previews.set(content.surfaceId, content);
    }
    this.send(richUiPreviewFrame(content));
    this.options.onPreview?.(content);
  }

  clearPreviews(keepFailures = false): void {
    for (const { surfaceId, runId, status } of this.previews.values()) {
      if (keepFailures && status === "failed") {
        this.previews.delete(surfaceId);
        continue;
      }
      this.preview({ surfaceId, runId, status: "removed" });
    }
  }

  /**
   * Sends a delta or other frame and queues it for the log. Resolves at once, unless the batch is
   * full while the previous one is still being written: then once that write is done (backpressure).
   * Dropped after close or halt.
   */
  async emit(frame: BaseEvent): Promise<void> {
    if (this.closed || this.haltedBy) return;
    const wire = toWireEvent({ type: frame.type, payload: frame });
    if (wire) this.send(wire);
    this.pending.push(frame as Frame);
    this.pendingBytes += frameBytes(frame);
    if (this.pending.length === 1) this.armCheckpoint();
    const { batchMaxBytes, batchMaxFrames } = this.options.config;
    if (this.pending.length >= batchMaxFrames || this.pendingBytes >= batchMaxBytes) {
      await this.writes;
      if (!this.haltedBy && this.pending.length > 0) this.flush();
    }
  }

  /**
   * Writes a boundary after every earlier write: `write` gets the pending frames (coalesced; none
   * with dropPending), stores them ahead of its own rows in one transaction and returns all the
   * rows it stored; the boundary's own rows are then sent. When `write` throws, the pending frames are kept for the next write and the error
   * is rethrown.
   */
  async commit(write: BoundaryWrite, options: { dropPending?: boolean } = {}): Promise<"written" | "fenced"> {
    this.clearCheckpoint();
    // The commit takes its place in the chain now: a write queued while it waits comes after it.
    const previous = this.writes;
    let done!: () => void;
    this.writes = new Promise((resolve) => (done = resolve));
    try {
      await previous;
      const batch = this.takePending();
      this.inFlight.push(batch);
      const coalesced = options.dropPending ? [] : coalesceDeltas(batch);
      let rows;
      try {
        rows = await write(coalesced);
      } catch (error) {
        this.landed(batch);
        if (!options.dropPending) this.restorePending(batch);
        throw error;
      }
      this.landed(batch, rows === "fenced" ? undefined : rows.at(-1)?.seq);
      if (rows === "fenced") return "fenced";
      // The batch rows come first and were sent as they were emitted.
      for (const row of rows.slice(coalesced.length)) {
        const wire = toWireEvent(row);
        if (wire?.type === EventType.ACTIVITY_SNAPSHOT && "activityType" in wire && wire.activityType === A2UI_ACTIVITY &&
          "messageId" in wire && typeof wire.messageId === "string") this.previews.delete(wire.messageId);
        if (wire) this.send(wire);
      }
      return "written";
    } finally {
      done();
    }
  }

  /** After the run's terminal: later frames are dropped, no checkpoint is armed. */
  close(): void {
    this.clearPreviews(true);
    this.closed = true;
    this.clearCheckpoint();
  }

  private armCheckpoint(): void {
    const { checkpointMs } = this.options.config;
    if (checkpointMs <= 0 || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, checkpointMs);
  }

  private clearCheckpoint(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private send(frame: BaseEvent): void {
    this.noteActivity();
    for (const listener of this.listeners) listener(frame);
  }

  /** A write of `batch` returned; `seq` is the highest it stored, absent when it stored nothing. */
  private landed(batch: Frame[], seq?: number): void {
    this.inFlight = this.inFlight.filter((candidate) => candidate !== batch);
    if (seq !== undefined && seq > this.lastSeq) this.lastSeq = seq;
  }

  private takePending(): Frame[] {
    const batch = this.pending;
    this.pending = [];
    this.pendingBytes = 0;
    this.restoredFrames = 0;
    return batch;
  }

  /**
   * Frames of a failed write go back in front of what was queued since, after the frames of
   * batches restored before it (taken earlier, restored first: writes run in take order).
   */
  private restorePending(batch: Frame[]): void {
    const at = this.restoredFrames;
    this.pending = [...this.pending.slice(0, at), ...batch, ...this.pending.slice(at)];
    this.restoredFrames = at + batch.length;
    this.pendingBytes = this.pending.reduce((sum, frame) => sum + frameBytes(frame as BaseEvent), 0);
  }

  /** Writes the pending frames as a checkpoint batch, after the writes already queued. */
  private flush(): void {
    this.clearCheckpoint();
    if (this.pending.length === 0 || this.haltedBy) return;
    const batch = this.takePending();
    this.inFlight.push(batch);
    this.writes = this.writes.then(async () => {
      if (this.haltedBy) {
        this.landed(batch);
        this.restorePending(batch);
        return;
      }
      try {
        const written = await this.options.writeBatch(coalesceDeltas(batch));
        this.landed(batch, written === "fenced" ? undefined : written.lastSeq);
        if (written === "fenced") this.halt({ reason: "fenced" });
      } catch (error) {
        this.landed(batch);
        this.restorePending(batch);
        this.halt({ reason: "error", error });
      }
    });
  }

  private halt(halt: PipelineHalt): void {
    if (this.haltedBy) return;
    this.haltedBy = halt;
    this.clearCheckpoint();
    this.options.onHalt(halt);
  }
}
