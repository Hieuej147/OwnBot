import { and, asc, desc, eq, getTableColumns, gt, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { publishChanges, type Db, type DbTransaction } from "../client.ts";
import { events, threads, type Event } from "../schema.ts";
import { ACTIVITY_MAX_DELTAS, BOT_MEMORY_CHANGED_EVENT, COMPUTER_ACTIVITY_LIMIT, CONTEXT_COMPACTED_EVENT, SANDBOX_COMMAND_ACTIVITY, type ChangeEvent } from "@ownbot/contracts";
import { threadChange } from "./thread-changes.ts";

export interface ThreadEventInput {
  runId?: string | null;
  type: string;
  payload: unknown;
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
  // Ordinary stream checkpoints only wake the run tail. These frames mark durable history boundaries.
  const historyChanged = inserted.some(({ type, runId, payload }) => {
    if (type === "RUN_STARTED" || type === "ownbot.context_cleared") return true;
    if (type !== "CUSTOM") return false;
    const name = (payload as { name?: string } | null)?.name;
    return name === CONTEXT_COMPACTED_EVENT || (runId === null &&
      (name === BOT_MEMORY_CHANGED_EVENT || name === "routine.created" || name === "routine.updated" || name === "routine.fired"));
  });
  if (computerActivity || historyChanged) {
    const [thread] = await tx.select({ id: threads.id, userId: threads.userId, botId: threads.botId })
      .from(threads).where(eq(threads.id, input.threadId));
    if (thread) {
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
      .select({ seq: events.seq })
      .from(events)
      .where(and(eq(events.threadId, input.threadId), eq(events.id, input.lastSeenEventId)))
      .limit(1);
    afterSeq = seen?.seq ?? null;
  }

  const where =
    afterSeq === null
      ? eq(events.threadId, input.threadId)
      : and(eq(events.threadId, input.threadId), gt(events.seq, afterSeq));

  return db.select().from(events).where(where).orderBy(asc(events.seq));
}

/** One run's events of the user's thread with seq <= `maxSeq`, in seq order; empty when the thread is not the user's. */
export async function loadRunEventsThrough(
  db: Db,
  input: { threadId: string; userId: string; runId: string; maxSeq: number },
): Promise<Event[]> {
  return db
    .select(getTableColumns(events))
    .from(events)
    .innerJoin(threads, eq(events.threadId, threads.id))
    .where(
      and(
        eq(events.threadId, input.threadId),
        eq(threads.userId, input.userId),
        eq(events.runId, input.runId),
        lte(events.seq, input.maxSeq),
      ),
    )
    .orderBy(asc(events.seq));
}

/** The user's thread's events with seq > `afterSeq`, in seq order; empty when the thread is not the user's. */
export async function loadThreadEventsAfter(
  db: Db | DbTransaction,
  input: { threadId: string; userId: string; afterSeq: number },
): Promise<Event[]> {
  return db
    .select(getTableColumns(events))
    .from(events)
    .innerJoin(threads, eq(events.threadId, threads.id))
    .where(and(eq(events.threadId, input.threadId), eq(threads.userId, input.userId), gt(events.seq, input.afterSeq)))
    .orderBy(asc(events.seq));
}

/** The highest seq of the user's thread's events; 0 when it has none or is not the user's. */
export async function maxThreadSeq(db: Db, input: { threadId: string; userId: string }): Promise<number> {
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
  const [row] = await db
    .select({
      seq: sql`coalesce(min(${events.seq}) filter (where ${events.runId} = ${input.runId}), coalesce(max(${events.seq}), 0) + 1)`.mapWith(
        Number,
      ),
    })
    .from(events)
    .innerJoin(threads, eq(events.threadId, threads.id))
    .where(and(eq(events.threadId, input.threadId), eq(threads.userId, input.userId)));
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
  const commandActivity = sql`${events.payload}->>'activityType' = ${SANDBOX_COMMAND_ACTIVITY}`;
  const commands = db.$with("commands").as(db.select({
    threadId: events.threadId, runId: events.runId, seq: events.seq, messageId: messageId.as("message_id"),
  }).from(events)
    .innerJoin(threads, eq(threads.id, events.threadId))
    .where(and(eq(threads.userId, input.userId), eq(threads.botId, input.botId), isNotNull(events.runId),
      eq(events.type, "ACTIVITY_SNAPSHOT"), commandActivity))
    .orderBy(desc(events.createdAt), desc(events.threadId), desc(events.seq)).limit(COMPUTER_ACTIVITY_LIMIT));
  const frames = db.select(getTableColumns(events)).from(events)
    .where(and(eq(events.threadId, commands.threadId), eq(events.runId, commands.runId),
      gte(events.seq, commands.seq), inArray(events.type, ["ACTIVITY_SNAPSHOT", "ACTIVITY_DELTA"]),
      commandActivity, eq(messageId, commands.messageId)))
    .orderBy(asc(events.seq)).limit(ACTIVITY_MAX_DELTAS + 1).as("command_frames");
  return db.with(commands).select().from(commands).innerJoinLateral(frames, sql`true`)
    .then((rows) => rows.map((row) => row.command_frames));
}
