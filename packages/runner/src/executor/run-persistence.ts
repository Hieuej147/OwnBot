import type { BaseEvent } from "@ag-ui/core";
import type { ContextCompactionState, InternalMessageRole, MemoryContext, RunStatus } from "@ownbot/contracts";
import type { Frame } from "@ownbot/core";
import { type ArtifactVersionInput, type Db, type PendingApproval, type PendingRemoteApproval, type RemoteSurfaceBinding, type RunBatch, RunNotRunningError, RunStopRequestedError, appendMessages, appendRunBatch, finishRun } from "@ownbot/db";
import type { RunEventPipeline } from "./event-pipeline.ts";
import { FrameRefusedError } from "./run-errors.ts";
import { logIllegalTransition } from "./run-logging.ts";
import type { loggedFrame } from "../agui/event-log.ts";
import { loggedMessageLinked } from "../agui/event-log.ts";

type InsertedMessage = { id: string; role: InternalMessageRole | "reasoning"; content: unknown };

/** Uses the coordinator's pipeline and repository transactions without adding a write boundary. */
export function createRunPersistence(options: {
  db: Db;
  scope: { threadId: string; userId: string };
  runId: string;
  botId: string;
  pipeline: RunEventPipeline;
  cursor: { value: string | null };
  logged: (frames: readonly BaseEvent[]) => ReturnType<typeof loggedFrame>[];
  batchOf: (pending: readonly Frame[]) => RunBatch;
  logFenced: (current: RunStatus | null) => void;
  fence: () => void;
  releaseToolCalls: () => void;
  stop: AbortController;
  semanticMemoryEnabled?: boolean;
  memoryCarried: () => MemoryContext | undefined;
  remoteMemoryReview?: () => boolean;
  contextCheckpoint: () => { state: ContextCompactionState | null; event?: BaseEvent } | undefined;
  onInserted: (messages: readonly InsertedMessage[]) => void;
  onCommitted: (frames: readonly BaseEvent[]) => void;
  onSettled: () => void;
  onWonSettlement: () => void;
}) {
  const { db, scope, runId, botId, pipeline, cursor, logged, batchOf, logFenced, fence,
    releaseToolCalls, stop, semanticMemoryEnabled, memoryCarried, remoteMemoryReview, contextCheckpoint, onInserted, onCommitted, onSettled, onWonSettlement } = options;
  /**
   * Inserts messages as a chain under the cursor with their frames, after the pending batch, in one
   * transaction. False when nothing was written (the run was fenced). An id the thread already
   * holds rolls the whole write back (FrameRefusedError): the frame gate checked it against the
   * thread as it was read, the insert checks it against the thread as it is.
   */
  const insertMessages = async (
    messages: ReadonlyArray<{ id: string; role: InternalMessageRole | "reasoning"; content: unknown }>,
    frames: BaseEvent[],
    chatSteerId?: string,
    artifact?: ArtifactVersionInput,
    remoteSurface?: RemoteSurfaceBinding,
  ): Promise<boolean> => {
    const result = await pipeline.commit(async (pending) => {
      try {
        const written = await appendMessages(db, {
          ...scope,
          parentId: cursor.value,
          messages: messages.map((message) => ({ ...message, runId })),
          createdAt: new Date(),
          events: (inserted) => {
            if (inserted.length !== messages.length) throw new FrameRefusedError("duplicate_message_id");
            return [...logged(frames), ...inserted.map((linked) => loggedMessageLinked(runId, linked))];
          },
          batch: { runId, ...batchOf(pending), chatSteerId },
          artifact,
          remoteSurface,
        });
        cursor.value = written.inserted.at(-1)?.id ?? cursor.value;
        return written.events;
      } catch (error) {
        if (!(error instanceof RunNotRunningError)) throw error;
        logFenced(error.current);
        return "fenced";
      }
    });
    if (result === "fenced") {
      fence();
      return false;
    }
    onInserted(messages);
    return true;
  };

  const openMessage = (id: string, role: InternalMessageRole | "reasoning", content: unknown, frames: BaseEvent[], artifact?: ArtifactVersionInput,
    remoteSurface?: RemoteSurfaceBinding): Promise<boolean> =>
    insertMessages([{ id, role, content }], frames, undefined, artifact, remoteSurface);

  /** Writes boundary frames that insert no message, after the pending batch. False when fenced. */
  const commitFrames = async (frames: BaseEvent[], compaction?: { state: ContextCompactionState | null; rotation: boolean }): Promise<boolean> => {
    const result = await pipeline.commit(async (pending) => {
      const written = await appendRunBatch(db, { ...scope, runId, ...batchOf([...pending, ...(frames as Frame[])]), compaction });
      if (written.ok) return written.events;
      if (written.stopRequested) throw new RunStopRequestedError();
      logFenced(written.current);
      return "fenced";
    });
    if (result === "fenced") {
      fence();
      return false;
    }
    onCommitted(frames);
    return true;
  };

  /**
   * Settles the run by compare-and-set and logs the pending batch and its terminal frames in the
   * same transaction. A lost race (another writer settled the run first) writes and emits nothing;
   * it is logged. Only a running run is settled here: waiting_input -> completed|cancelled belongs
   * to the resume path. waiting_input records the run's pending approvals with its terminal.
   */
  const settle = async (
    to: "completed" | "failed" | "cancelled" | "waiting_input",
    frames: BaseEvent[],
    onWon: () => void,
    options: { dropPending?: boolean; preserveSecretRequest?: boolean; approvals?: readonly PendingApproval[]; remoteApprovals?: readonly PendingRemoteApproval[] } = {},
  ): Promise<void> => {
    let current: RunStatus | null = null;
    let committedStatus: RunStatus | undefined;
    const memory = memoryCarried();
    const context = contextCheckpoint();
    const result = await pipeline.commit(async (pending) => {
      const finished = await finishRun(db, {
        ...scope,
        runId,
        from: ["running"],
        to,
        finishedAt: new Date(),
        events: logged(context?.event ? [context.event, ...frames] : frames),
        contextCompaction: context?.state,
        semanticMemoryEnabled,
        remoteMemoryReview: remoteMemoryReview?.(),
        preserveSecretRequest: options.preserveSecretRequest,
        batch: batchOf(pending),
        ...(memory === undefined ? {} : { memoryDelivered: to === "completed" || to === "waiting_input" ? memory : null }),
        ...(options.approvals || options.remoteApprovals
          ? { approvals: { botId, pending: options.approvals ?? [], remote: options.remoteApprovals ?? [] } }
          : {}),
      });
      if (finished.ok) {
        committedStatus = finished.run.status;
        return finished.events;
      }
      current = finished.current;
      return "fenced";
    }, { dropPending: options.dropPending });
    onSettled();
    releaseToolCalls();
    pipeline.close();
    if (result === "fenced") {
      logIllegalTransition({ threadId: scope.threadId, runId, from: current, to });
      stop.abort();
      return;
    }
    onWonSettlement();
    if (committedStatus === to) onWon();
  };

  return { insertMessages, openMessage, commitFrames, settle };
}
