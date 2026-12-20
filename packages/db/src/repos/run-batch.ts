import { lockActorAccess } from "./actor-access.ts";
import { and, asc, eq, gt, lt, sql } from "drizzle-orm";
import { canReplaceA2uiSurface, readA2uiActivity, RichUiSurfaceSchema, type ContextCompactionState, type RunLease, type RunStatus } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { events, messages, runs, threads, type Event } from "../schema.ts";
import { type ThreadEventInput, insertEvents } from "./events.ts";
import { lockThreadForWrite } from "./threads.ts";
import { hasRunLease } from "./run-fence.ts";

/**
 * The new content of the run's messages that `written` touched. The caller can supply a
 * projection cursor to receive only the run's rows past that cursor, including its new writes.
 */
export type ProjectRunMessages = (
  runEvents: readonly Event[],
  written: readonly Event[],
) => ReadonlyArray<{ id: string; content: unknown }>;

/** What a run sent since its last write, written ahead of the next write of that run. */
export interface RunBatch {
  lease?: RunLease;
  /** Frames already sent (coalesced), logged before the write's own events, in order. */
  pending: readonly ThreadEventInput[];
  project: ProjectRunMessages;
  projectSinceSeq?: number;
}

/** The run is not running (or not in the thread): its write was refused and nothing was written. */
export class RunNotRunningError extends Error {
  constructor(
    readonly runId: string,
    readonly current: RunStatus | null,
  ) {
    super(`run ${runId} is not running (status ${current ?? "missing"})`);
    this.name = "RunNotRunningError";
  }
}

/**
 * Locks the run's row and reads its status; null when the run is not in the thread. With the run
 * row locked, no transition of the run can commit before this transaction does.
 */
export async function lockRunStatus(
  tx: DbTransaction,
  input: { threadId: string; runId: string; lease?: RunLease },
): Promise<RunStatus | null> {
  const [run] = await tx
    .select({ status: runs.status, leaseOwner: runs.leaseOwner })
    .from(runs)
    .where(and(eq(runs.threadId, input.threadId), eq(runs.id, input.runId)))
    .for("update");
  if (input.lease) {
    if (input.lease.threadId !== input.threadId || input.lease.runId !== input.runId || !(await hasRunLease(tx, input.lease))) return null;
  } else if (run?.leaseOwner !== null && run?.leaseOwner !== undefined) return null;
  return run?.status ?? null;
}

/**
 * Logs `events` for the run, then sets the content of the run's messages they touched from the
 * projection of all the run's rows. Only messages of this thread written by this run are updated.
 * The caller holds the thread row lock and has checked the run's status.
 */
export async function logRunEvents(
  tx: DbTransaction,
  input: {
    threadId: string;
    userId: string;
    runId: string;
    events: readonly ThreadEventInput[];
    project: ProjectRunMessages;
    projectSinceSeq?: number;
    createdAt?: Date;
  },
): Promise<Event[]> {
  const logged = await insertEvents(tx, input);
  if (logged.length === 0) return logged;
  const { projectSinceSeq } = input;
  const firstWritten = logged[0]!.seq;
  const previousRows = projectSinceSeq === firstWritten - 1 ? [] : await tx
    .select()
    .from(events)
    .where(and(eq(events.threadId, input.threadId), eq(events.runId, input.runId),
      projectSinceSeq === undefined ? undefined : and(gt(events.seq, projectSinceSeq), lt(events.seq, firstWritten))))
    .orderBy(asc(events.seq));
  const runEvents = projectSinceSeq === undefined ? previousRows : [...previousRows, ...logged.filter((row) => row.runId === input.runId)];
  for (const update of input.project(runEvents, logged)) {
    await tx
      .update(messages)
      .set({ content: update.content })
      .where(
        and(
          eq(messages.threadId, input.threadId),
          eq(messages.id, update.id),
          eq(messages.runId, input.runId),
        ),
      );
  }
  for (const event of logged) {
    if (event.type === "ACTIVITY_SNAPSHOT" && event.payload && typeof event.payload === "object") {
      const surface = readA2uiActivity(event.payload as Parameters<typeof readA2uiActivity>[0]);
      if (surface && "mutationToolCallId" in surface && surface.mutationToolCallId) {
        // The current run was projected above. An older anchor keeps its other message fields.
        const [anchor] = await tx.select({ content: messages.content, runId: messages.runId })
          .from(messages).innerJoin(threads, eq(messages.threadId, threads.id))
          .where(and(eq(messages.threadId, input.threadId), eq(threads.userId, input.userId),
            eq(messages.id, surface.anchorMessageId), eq(messages.role, "assistant"), eq(messages.contextSeq, threads.resetSeq)));
        if (!anchor) throw new Error("A2UI surface anchor is unavailable.");
        if (anchor.runId !== input.runId) {
          const content = anchor.content as { surfaces: unknown[] };
          if (!Array.isArray(content.surfaces)) throw new Error("A2UI surface anchor has no surfaces.");
          const index = content.surfaces.findIndex((entry) => {
            const previous = RichUiSurfaceSchema.safeParse(entry);
            return previous.success && canReplaceA2uiSurface(previous.data, surface);
          });
          if (index === -1) throw new Error("A2UI surface revision changed before commit.");
          const surfaces = [...content.surfaces];
          surfaces[index] = surface;
          await tx.update(messages).set({ content: { ...content, surfaces } }).where(and(
            eq(messages.threadId, input.threadId), eq(messages.id, surface.anchorMessageId),
            sql`exists (select 1 from ${threads} where ${threads.id} = ${messages.threadId} and ${threads.userId} = ${input.userId})`,
          ));
        }
      }
    }
    if (event.type !== "SUBAGENT_FINISHED" && event.type !== "SUBAGENT_ERROR") continue;
    const payload = event.payload as Record<string, unknown>;
    const subagentRunId = payload.subagentRunId;
    if (typeof subagentRunId !== "string") continue;
    const outcome = payload.outcome as { type?: unknown } | undefined;
    const status = event.type === "SUBAGENT_ERROR" ? "failed" : outcome?.type === "suspended" ? "suspended" : "completed";
    const result = event.type === "SUBAGENT_FINISHED" && typeof payload.result === "string" ? { result: payload.result } : {};
    const holders = await tx
      .select({ id: messages.id, content: messages.content })
      .from(messages)
      .innerJoin(threads, eq(messages.threadId, threads.id))
      .where(and(
        eq(messages.threadId, input.threadId),
        eq(threads.userId, input.userId),
        sql`${messages.content} -> 'subagents' @> ${JSON.stringify([{ subagentRunId }])}::jsonb`,
      ));
    for (const holder of holders) {
      const content = holder.content as Record<string, unknown>;
      if (!Array.isArray(content.subagents)) continue;
      const subagents = content.subagents.map((entry: unknown) =>
        typeof entry === "object" && entry !== null && (entry as Record<string, unknown>).subagentRunId === subagentRunId
          ? { ...entry, status, ...result }
          : entry,
      );
      await tx.update(messages).set({ content: { ...content, subagents } }).where(and(
        eq(messages.threadId, input.threadId),
        eq(messages.id, holder.id),
        sql`exists (select 1 from ${threads} where ${threads.id} = ${messages.threadId} and ${threads.userId} = ${input.userId})`,
      ));
    }
  }
  return logged;
}

export type AppendRunBatchResult =
  | { ok: true; events: Event[] }
  | { ok: false; current: RunStatus | null; stopRequested?: true };

/**
 * Writes a run's checkpoint batch in one transaction holding the thread row lock: only while the
 * run is running (the fence; otherwise nothing is written and `current` is the status found),
 * all rows in one insert with consecutive seqs, and the content of the messages the batch touched.
 * Throws IsolationError when the thread is not the user's.
 */
export async function appendRunBatch(
  db: Db,
  input: { threadId: string; userId: string; runId: string; compaction?: { state: ContextCompactionState | null; rotation: boolean } } & RunBatch,
): Promise<AppendRunBatchResult> {
  return db.transaction(async (tx) => {
    await lockThreadForWrite(tx, input);
    const current = await lockRunStatus(tx, input);
    if (current !== "running") return { ok: false, current };
    if (!await lockActorAccess(tx, input.userId)) return { ok: false, current, stopRequested: true };
    if (input.compaction?.rotation && input.lease && !(await hasRunLease(tx, input.lease, { allowStop: false }))) {
      return await hasRunLease(tx, input.lease) ? { ok: false, current, stopRequested: true } : { ok: false, current: null };
    }
    if (input.compaction) {
      await tx.update(threads).set({
        contextCompaction: input.compaction.state,
        ...(input.compaction.rotation ? { memoryDelivered: null } : {}),
      }).where(and(eq(threads.id, input.threadId), eq(threads.userId, input.userId)));
    }
    const logged = await logRunEvents(tx, {
      threadId: input.threadId,
      userId: input.userId,
      runId: input.runId,
      events: input.pending.map((event) => ({ ...event, runId: input.runId })),
      project: input.project,
      projectSinceSeq: input.projectSinceSeq,
    });
    return { ok: true, events: logged };
  });
}
