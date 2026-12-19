import { and, asc, desc, eq, exists, getTableColumns, gt, gte, inArray, isNotNull, lte, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { publishChanges, type Db, type DbTransaction } from "../client.ts";
import { events, runs, threads, type Event, type Run } from "../schema.ts";
import { ACTIVITY_MAX_DELTAS, BOT_MEMORY_CHANGED_EVENT, COMPUTER_ACTIVITY_LIMIT, CONTEXT_COMPACTED_EVENT, PLAN_ACTIVITY, PROVIDER_ACTIVITY_TOOL, SANDBOX_COMMAND_ACTIVITY, TASK_REPORT_EVENT, type ChangeEvent } from "@ownbot/contracts";
import { threadChange } from "./thread-changes.ts";
import { getThreadTask, publishTasksChange } from "./task-activity.ts";

export interface ThreadEventInput {
  runId?: string | null;
  type: string;
  payload: unknown;
}

/** Keep the failure state for recovery and usage while closing the notice quietly in chat. */
export function taskNoticeTerminalEvents(run: Run, frames: readonly ThreadEventInput[]): readonly ThreadEventInput[] {
  if (!run.executionIntent?.taskReports?.notice) return frames;
  return frames.map((frame) => frame.type === "RUN_ERROR" ? {
    runId: run.id, type: "RUN_FINISHED", payload: { type: "RUN_FINISHED", threadId: run.threadId, runId: run.id },
  } : frame);
}

function throughEventSeq(seq: number) {
  return or(lte(events.seq, seq), and(eq(events.seq, seq + 1), isNotNull(events.compactedTextHead)));
}

function sliceCompactedText(row: Event, after?: number, through?: number): Event {
  const head = row.compactedTextHead;
  if (!head) return row;
  const headSeq = row.seq - 1;
  const payload = row.payload as { delta: string };
  if (headSeq === through) {
    return { ...row, id: head.id, seq: headSeq, createdAt: new Date(head.createdAt),
      payload: { ...payload, delta: payload.delta.slice(0, head.length) }, compactedTextHead: null };
  }
  if (headSeq === after) {
    return { ...row, payload: { ...payload, delta: payload.delta.slice(head.length) }, compactedTextHead: null };
  }
  return row;
}

/**
 * Inserts events in order with the next seqs of their thread, in one statement: the thread's max
 * seq is read once and the rows numbered from it. The caller must hold the thread row lock
 * (lockThreadForWrite) in `tx`: two unlocked inserts in one thread can read the same max(seq).
 * Returns the stored rows in seq order.
 */
export async function insertEvents(
  tx: DbTransaction,
  input: { threadId: string; events: readonly ThreadEventInput[]; createdAt?: Date },
): Promise<Event[]> {
  if (input.events.length === 0) return [];
  const [row] = await tx
    .select({ next: sql`coalesce(max(${events.seq}), 0) + 1`.mapWith(Number) })
    .from(events)
    .where(eq(events.threadId, input.threadId));
  const next = row!.next;
  const inserted = await tx
    .insert(events)
    .values(
      input.events.map((event, index) => ({
        threadId: input.threadId,
        runId: event.runId ?? null,
        type: event.type,
        payload: event.payload ?? null,
        seq: next + index,
        ...(input.createdAt ? { createdAt: input.createdAt } : {}),
      })),
    )
    .returning();
  // Transactional hint only: listeners always re-read seqs from the durable log.
  await tx.execute(sql`select pg_notify('ownbot_events', ${input.threadId})`);
  const computerActivity = inserted.some(({ type, payload }) => (type === "ACTIVITY_SNAPSHOT" || type === "ACTIVITY_DELTA") &&
      (payload as { activityType?: string } | null)?.activityType === SANDBOX_COMMAND_ACTIVITY);
  const planChanged = inserted.some(({ type, payload }) => type === "ACTIVITY_SNAPSHOT" &&
    (payload as { activityType?: string } | null)?.activityType === PLAN_ACTIVITY);
  // Ordinary stream checkpoints only wake the run tail. These frames mark durable history boundaries.
  const historyChanged = inserted.some(({ type, runId, payload }) => {
    if (type === "RUN_STARTED" || type === "ownbot.context_cleared") return true;
    if (type !== "CUSTOM") return false;
    const name = (payload as { name?: string } | null)?.name;
    return name === CONTEXT_COMPACTED_EVENT || (runId === null &&
      (name === TASK_REPORT_EVENT || name === BOT_MEMORY_CHANGED_EVENT || name === "routine.created" || name === "routine.updated" || name === "routine.fired"));
  });
  if (computerActivity || historyChanged || planChanged) {
    const [thread] = await tx.select({ id: threads.id, userId: threads.userId, botId: threads.botId })
      .from(threads).where(eq(threads.id, input.threadId));
    if (thread) {
      if (planChanged && await getThreadTask(tx, { userId: thread.userId, threadId: thread.id })) await publishTasksChange(tx, thread.userId);
      const changes: { userIds: string[]; change: ChangeEvent }[] = [];
      if (computerActivity) changes.push({ userIds: [thread.userId], change: { topic: "computer-activity", id: thread.botId } });
      if (historyChanged) changes.push(threadChange(thread));
      await publishChanges(tx, changes);
    }
  }
  return inserted.sort((a, b) => a.seq - b.seq);
}

export async function replayEvents(
  db: Db,
  input: { threadId: string; lastSeenEventId?: string | null },
): Promise<Event[]> {
  let afterSeq: number | null = null;
  if (input.lastSeenEventId) {
    const [seen] = await db
      .select({ seq: sql`case when ${events.id}::text = ${input.lastSeenEventId} then ${events.seq} else ${events.seq} - 1 end`.mapWith(Number) })
      .from(events)
      .where(and(eq(events.threadId, input.threadId), or(eq(events.id, input.lastSeenEventId), sql`${events.compactedTextHead}->>'id' = ${input.lastSeenEventId}`)))
      .limit(1);
    afterSeq = seen?.seq ?? null;
  }

  const where =
    afterSeq === null
      ? eq(events.threadId, input.threadId)
      : and(eq(events.threadId, input.threadId), gt(events.seq, afterSeq));

  const rows = await db.select().from(events).where(where).orderBy(asc(events.seq));
  return rows.map((row) => sliceCompactedText(row, afterSeq ?? undefined));
}

/** One run's events of the user's thread with seq <= `maxSeq`, in seq order; empty when the thread is not the user's. */
export async function loadRunEventsThrough(
  db: Db,
  input: { threadId: string; userId: string; runId: string; maxSeq: number },
): Promise<Event[]> {
  const rows = await db
    .select(getTableColumns(events))
    .from(events)
    .innerJoin(threads, eq(events.threadId, threads.id))
    .where(
      and(
        eq(events.threadId, input.threadId),
        eq(threads.userId, input.userId),
        eq(events.runId, input.runId),
        throughEventSeq(input.maxSeq),
      ),
    )
    .orderBy(asc(events.seq));
  return rows.map((row) => sliceCompactedText(row, undefined, input.maxSeq));
}

/** The user's thread's events with seq > `afterSeq`, in seq order; empty when the thread is not the user's. */
export async function loadThreadEventsAfter(
  db: Db | DbTransaction,
  input: { threadId: string; userId: string; afterSeq: number; throughSeq?: number; limit?: number },
): Promise<Event[]> {
  if (input.throughSeq !== undefined && input.afterSeq >= input.throughSeq) return [];
  const query = db
    .select(getTableColumns(events))
    .from(events)
    .innerJoin(threads, eq(events.threadId, threads.id))
    .where(and(eq(events.threadId, input.threadId), eq(threads.userId, input.userId), gt(events.seq, input.afterSeq),
      input.throughSeq === undefined ? undefined : throughEventSeq(input.throughSeq)))
    .orderBy(asc(events.seq));
  const rows = await (input.limit === undefined ? query : query.limit(input.limit));
  return rows.map((row) => sliceCompactedText(row, input.afterSeq, input.throughSeq));
}

/** The highest seq of the user's thread's events; 0 when it has none or is not the user's. */
export async function maxThreadSeq(db: Db | DbTransaction, input: { threadId: string; userId: string }): Promise<number> {
  const [row] = await db
    .select({ max: sql`coalesce(max(${events.seq}), 0)`.mapWith(Number) })
    .from(events)
    .innerJoin(threads, eq(events.threadId, threads.id))
    .where(and(eq(events.threadId, input.threadId), eq(threads.userId, input.userId)));
  return row?.max ?? 0;
}

/**
 * The seq of the run's first event, its RUN_STARTED; while the run has none stored yet, the seq its
 * RUN_STARTED will take (the thread's next: only the running run writes to its thread).
 */
export async function runStartSeq(db: Db | DbTransaction, input: { threadId: string; userId: string; runId: string }): Promise<number> {
  // Build the subqueries separately so Drizzle does not strip the outer thread qualifier.
  const firstRunEvent = db.select({ seq: sql`min(${events.seq} - case when ${events.compactedTextHead} is null then 0 else 1 end)` })
    .from(events).where(and(eq(events.threadId, threads.id), eq(events.runId, input.runId)));
  const nextThreadEvent = db.select({ seq: sql`${events.seq} + 1` })
    .from(events).where(eq(events.threadId, threads.id)).orderBy(desc(events.seq)).limit(1);
  const [row] = await db
    .select({ seq: sql`coalesce((${firstRunEvent}), (${nextThreadEvent}), 1)`.mapWith(Number) })
    .from(threads)
    .where(and(eq(threads.id, input.threadId), eq(threads.userId, input.userId)));
  return row?.seq ?? 1;
}

export async function listContextCompactionMarkers(db: Db, input: { userId: string; threadId: string }) {
  return db.select({ seq: events.seq, payload: events.payload }).from(events)
    .innerJoin(threads, and(eq(threads.id, events.threadId), eq(threads.userId, input.userId)))
    .where(and(eq(events.threadId, input.threadId), eq(events.type, "CUSTOM"), sql`${events.payload}->>'name' = ${CONTEXT_COMPACTED_EVENT}`))
    .orderBy(asc(events.seq));
}

/** The user's thread's event log in seq order; empty when the thread is not the user's. */
export async function loadThreadEvents(
  db: Db | DbTransaction,
  input: { threadId: string; userId: string },
): Promise<Event[]> {
  return db
    .select(getTableColumns(events))
    .from(events)
    .innerJoin(threads, eq(events.threadId, threads.id))
    .where(and(eq(events.threadId, input.threadId), eq(threads.userId, input.userId)))
    .orderBy(asc(events.seq));
}

/** Thread-level events are written by routine transactions, outside every runtime's run stream. */
export async function listRoutineThreadEvents(db: Db, userId: string, threadId: string) {
  return db.select({ seq: events.seq, createdAt: events.createdAt, payload: events.payload }).from(events)
    .innerJoin(threads, and(eq(threads.id, events.threadId), eq(threads.userId, userId)))
    .where(and(eq(events.threadId, threadId), eq(events.type, "CUSTOM"), sql`${events.runId} is null and ${events.payload}->>'name' in ('routine.created', 'routine.updated', 'routine.fired')`))
    .orderBy(asc(events.seq));
}

/** The memory changes committed by the thread's completed turns (thread-level, written at commit). */
export async function listMemoryChangeThreadEvents(db: Db, userId: string, threadId: string) {
  return db.select({ seq: events.seq, createdAt: events.createdAt, payload: events.payload }).from(events)
    .innerJoin(threads, and(eq(threads.id, events.threadId), eq(threads.userId, userId)))
    .where(and(eq(events.threadId, threadId), eq(events.type, "CUSTOM"), sql`${events.runId} is null and ${events.payload}->>'name' = ${BOT_MEMORY_CHANGED_EVENT}`))
    .orderBy(asc(events.seq));
}

export async function listComputerCommandEvents(db: Db, input: { userId: string; botId: string }) {
  const messageId = sql<string>`${events.payload}->>'messageId'`;
  const toolCallId = sql<string>`${events.payload}->>'toolCallId'`;
  const commandActivity = sql`${events.payload}->>'activityType' = ${SANDBOX_COMMAND_ACTIVITY}`;
  const toolName = sql<string>`${events.payload}->>'toolCallName'`;
  const related = alias(events, "related_command_event");
  const sameCall = and(eq(related.threadId, events.threadId), eq(related.runId, events.runId),
    gte(related.seq, events.seq), sql`${related.payload}->>'toolCallId' = ${toolCallId}`);
  // The provider activity envelope is written as one JSON args frame with the tool first.
  const observedCommand = and(eq(toolName, PROVIDER_ACTIVITY_TOOL), exists(db.select({ one: sql`1` }).from(related)
    .where(and(sameCall, eq(related.type, "TOOL_CALL_ARGS"),
      sql`${related.payload}->>'delta' like ${'{"tool":"Bash",%'}`))));
  const replacedCall = db.select({ one: sql`1` }).from(related)
    .where(and(eq(related.threadId, events.threadId), eq(related.runId, events.runId), gte(related.seq, events.seq), or(
      and(eq(related.type, "ACTIVITY_SNAPSHOT"), sql`${related.payload}->>'activityType' = ${SANDBOX_COMMAND_ACTIVITY}`,
        sql`${related.payload}->'content'->>'toolCallId' = ${toolCallId}`),
      and(eq(related.type, "TOOL_CALL_RESULT"), sql`${related.payload}->>'toolCallId' = ${toolCallId}`,
        sql`${related.payload} #>> '{metadata,ownbot,error}' = 'provider_permission_requested'`),
    )));
  const commands = db.$with("commands").as(db.select({
    threadId: events.threadId, runId: events.runId, seq: events.seq, type: events.type,
    messageId: messageId.as("message_id"),
    callId: sql<string>`coalesce(${toolCallId}, ${events.payload}->'content'->>'toolCallId')`.as("call_id"),
  }).from(events)
    .innerJoin(threads, eq(threads.id, events.threadId))
    .where(and(eq(threads.userId, input.userId), eq(threads.botId, input.botId), isNotNull(events.runId),
      or(
        and(eq(events.type, "ACTIVITY_SNAPSHOT"), commandActivity),
        and(eq(events.type, "TOOL_CALL_START"), or(eq(toolName, "run_command"), observedCommand), notExists(replacedCall)),
      )))
    .orderBy(desc(events.createdAt), desc(events.threadId), desc(events.seq)).limit(COMPUTER_ACTIVITY_LIMIT));
  const frames = db.select(getTableColumns(events)).from(events)
    .where(and(eq(events.threadId, commands.threadId), eq(events.runId, commands.runId), or(
      and(gte(events.seq, commands.seq), inArray(events.type, ["ACTIVITY_SNAPSHOT", "ACTIVITY_DELTA"]),
        commandActivity, eq(messageId, commands.messageId)),
      and(or(eq(commands.type, "ACTIVITY_SNAPSHOT"), gte(events.seq, commands.seq)), eq(toolCallId, commands.callId),
        inArray(events.type, ["TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT"])),
    )))
    .orderBy(asc(events.seq)).limit(2 * (ACTIVITY_MAX_DELTAS + 1)).as("command_frames");
  return db.with(commands).select({
    id: frames.id, threadId: frames.threadId, runId: frames.runId, seq: frames.seq, createdAt: frames.createdAt,
    type: frames.type, payload: frames.payload, runStatus: runs.status,
  }).from(commands)
    .innerJoinLateral(frames, sql`true`)
    .leftJoin(runs, and(eq(runs.threadId, commands.threadId), eq(runs.id, commands.runId)))
    .orderBy(asc(frames.threadId), asc(frames.seq));
}
