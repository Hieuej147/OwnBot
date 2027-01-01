import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { publishChanges, type Db, type DbTransaction } from "../client.ts";
import { botAccessCondition, getAccessibleBot } from "./host-access.ts";
import { pauseRoutines } from "./routine-pauses.ts";
import { stageRemoteConversationDeletion } from "./remote-conversations.ts";
import { IsolationError } from "../scope.ts";
import { botInboxes, bots, channelBotThreads, schedules, tasks, threads, type NewThread, type Thread } from "../schema.ts";
import { publishThreadChanges, threadChange } from "./thread-changes.ts";
import { publishTasksChange, taskThreadScope } from "./task-activity.ts";

export interface CreateThreadInput {
  id?: string;
  userId: string;
  botId: string;
  title?: string | null;
  autoTitle?: true;
}

/** Explicit titles are protected from generation unless they came from the first message. */
export async function createThread(db: Db | DbTransaction, input: CreateThreadInput): Promise<Thread> {
  if (!await getAccessibleBot(db, input)) throw new IsolationError("The actor cannot use this bot");
  const title = input.title ?? null;
  const values: NewThread = {
    userId: input.userId,
    botId: input.botId,
    title,
    titleSource: title === null ? null : input.autoTitle ? "first_message" : "user",
  };
  if (input.id !== undefined) values.id = input.id;
  return db.transaction(async (tx) => {
    const [thread] = await tx.insert(threads).values(values).returning();
    await publishChanges(tx, [threadChange(thread!)]);
    return thread!;
  });
}

/**
 * Inserts an untitled thread with the given id unless a thread with that id exists already (any
 * owner); undefined then, and nothing was written. Two first runs racing on a new thread id create
 * it once.
 */
export async function createThreadIfAbsent(
  db: Db,
  input: { id: string; userId: string; botId: string },
): Promise<Thread | undefined> {
  if (!await getAccessibleBot(db, input)) throw new IsolationError("The actor cannot use this bot");
  const [thread] = await db
    .insert(threads)
    .values({ id: input.id, userId: input.userId, botId: input.botId, title: null, titleSource: null })
    // Every unique index arbitrates, not only the primary key: two inserts of one new id that both pass
    // the pre-check can meet on threads_id_user_bot_unique first, which ON CONFLICT (id) does not absorb.
    .onConflictDoNothing()
    .returning();
  return thread;
}

export async function getThreadById(
  db: Db | DbTransaction,
  input: { threadId: string },
): Promise<Thread | undefined> {
  const [thread] = await db
    .select()
    .from(threads)
    .where(eq(threads.id, input.threadId))
    .limit(1);
  return thread;
}

/** Every thread with its owner, oldest first: for operator scripts that walk the whole database. */
export async function listThreadOwners(
  db: Db | DbTransaction,
): Promise<Array<{ id: string; userId: string }>> {
  return db
    .select({ id: threads.id, userId: threads.userId })
    .from(threads)
    .orderBy(asc(threads.createdAt), asc(threads.id));
}

/** Non-archived chats of one of the user's bots, most recently active first. A channel's execution thread is not a chat: it is left out. */
export async function listThreadsForBot(
  db: Db,
  input: { userId: string; botId: string },
): Promise<Thread[]> {
  return db
    .select()
    .from(threads)
    .where(
      and(
        eq(threads.userId, input.userId),
        eq(threads.botId, input.botId),
        isNull(threads.archivedAt),
        channelThreadGuard(),
      ),
    )
    .orderBy(desc(threads.updatedAt), desc(threads.createdAt));
}

export async function getThreadForUser(
  db: Db | DbTransaction,
  input: { threadId: string; userId: string },
): Promise<Thread | undefined> {
  const [thread] = await db.select().from(threads)
    .where(and(eq(threads.id, input.threadId), eq(threads.userId, input.userId))).limit(1);
  return thread;
}

/**
 * One page of the user's non-archived threads across every non-archived bot of theirs, most recently
 * active first (updated_at, then id, descending). `cursor` is the id of the last thread of the previous
 * page and is resolved within the user's own threads only; nextCursor is null on the last page.
 * Incremental pages (changedSince) walk changed_at instead: they include archived chats, and list chats the
 * actor can no longer see (archived bot, lost access) only by id, in `removed`, so clients drop them.
 */
export async function listThreadsForUser(
  db: Db,
  input: { userId: string; limit: number; cursor?: string; changedSince?: string },
): Promise<{ threads: Thread[]; removed: string[]; nextCursor: string | null; syncedAt: string }> {
  // Take the watermark before reading rows. Keep database precision in the wire cursor. It trails the
  // clock so a transaction that started earlier and commits after this read is still returned next time;
  // the overlap only repeats a few rows, which clients merge by id.
  const [clock] = await db.execute<{ synced_at: string }>(sql`
    select to_char((clock_timestamp() - interval '30 seconds') at time zone 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as synced_at
  `);
  const delta = input.changedSince !== undefined;
  const order = delta ? threads.changedAt : threads.updatedAt;
  const visible = and(isNull(bots.archivedAt), botAccessCondition(input.userId))!;
  const rows = await db
    .select({ thread: threads, visible: delta ? sql<boolean>`${visible}` : sql<boolean>`true` })
    .from(threads)
    .innerJoin(bots, eq(bots.id, threads.botId))
    .where(
      and(
        eq(threads.userId, input.userId),
        delta ? sql`${threads.changedAt} > ${input.changedSince}::timestamptz` : and(isNull(threads.archivedAt), visible),
        channelThreadGuard(),
        input.cursor === undefined
          ? undefined
          : sql`(${order}, ${threads.id}) < (select ${sql.raw(delta ? "changed_at" : "updated_at")}, id from ${threads} where id = ${input.cursor} and user_id = ${input.userId})`,
      ),
    )
    .orderBy(desc(order), desc(threads.id))
    .limit(input.limit + 1);
  const page = rows.slice(0, input.limit);
  return {
    threads: page.filter((row) => row.visible).map((row) => row.thread),
    removed: page.filter((row) => !row.visible).map((row) => row.thread.id),
    nextCursor: rows.length > input.limit ? page[page.length - 1]!.thread.id : null,
    syncedAt: clock!.synced_at,
  };
}

/**
 * Renames a non-archived thread of the user; undefined when there is no such thread. The title is
 * the user's from then on: a generated title never replaces it.
 */
export async function renameThread(
  db: Db,
  input: { threadId: string; userId: string; title: string; fromBot?: true },
): Promise<Thread | undefined> {
  return db.transaction(async (tx) => {
    const [thread] = await tx
      .update(threads)
      .set({ title: input.title, titleSource: "user", updatedAt: new Date() })
      .where(and(
        eq(threads.id, input.threadId),
        eq(threads.userId, input.userId),
        isNull(threads.archivedAt),
        input.fromBot ? sql`not exists (select 1 from ${tasks} where ${taskThreadScope(input)})` : undefined,
      ))
      .returning();
    if (thread) {
      await syncTaskTitle(tx, input);
      await publishChanges(tx, [threadChange(thread)]);
    }
    return thread;
  });
}

/**
 * Titles a non-archived thread of the user that has no title yet, from its first user message.
 * False when it already had one (or is archived, or not the user's). Not activity: updated_at stays.
 */
export async function setFirstMessageTitle(
  db: Db | DbTransaction,
  input: { threadId: string; userId: string; title: string },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(threads)
      .set({ title: input.title, titleSource: "first_message" })
      .where(
        and(
          eq(threads.id, input.threadId),
          eq(threads.userId, input.userId),
          isNull(threads.title),
          isNull(threads.archivedAt),
        ),
      )
      .returning({ id: threads.id });
    await publishChanges(tx, rows.map(({ id }) => threadChange({ id, userId: input.userId })));
    return rows.length > 0;
  });
}

/**
 * Replaces the first-message title of a non-archived thread of the user with a generated one, in
 * one compare-and-set: false when the title is no longer the first-message one (the user renamed
 * the thread, or it was generated already). Not activity: updated_at stays.
 */
export async function setGeneratedTitle(
  db: Db | DbTransaction,
  input: { threadId: string; userId: string; title: string },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(threads)
      .set({ title: input.title, titleSource: "ai" })
      .where(and(
        eq(threads.id, input.threadId),
        eq(threads.userId, input.userId),
        eq(threads.titleSource, "first_message"),
        isNull(threads.archivedAt),
        sql`not exists (select 1 from ${tasks} where ${taskThreadScope(input)} and ${tasks.archivedAt} is not null)`,
      ))
      .returning({ id: threads.id });
    if (rows.length) {
      await syncTaskTitle(tx, input);
      await publishChanges(tx, [threadChange({ id: input.threadId, userId: input.userId })]);
    }
    return rows.length > 0;
  });
}

async function syncTaskTitle(tx: DbTransaction, input: { threadId: string; userId: string; title: string }) {
  const [task] = await tx.update(tasks).set({ title: input.title }).where(taskThreadScope(input)).returning({ id: tasks.id });
  if (task) await publishTasksChange(tx, input.userId);
}

/** A bot's active inbox remains addressable for as long as the bot is active. */
function activeInboxGuard() {
  return sql`not exists (select 1 from ${botInboxes}
    join ${bots} on ${bots.id} = ${botInboxes.botId}
    where ${botInboxes.threadId} = ${threads.id} and ${botInboxes.userId} = ${threads.userId}
      and ${bots.archivedAt} is null)`;
}

/**
 * Execution threads are reached from their group or task. Only explicit thread operations
 * that also work from Tasks may opt in to task execution threads.
 */
export function channelThreadGuard(options?: { includeTaskThreads: true }) {
  return sql`not exists (select 1 from ${channelBotThreads}
    where ${channelBotThreads.threadId} = ${threads.id} and ${channelBotThreads.userId} = ${threads.userId})
    and ${options?.includeTaskThreads ? sql`true` : sql`not exists (select 1 from ${tasks}
      where ${tasks.executionThreadId} = ${threads.id} and ${tasks.userId} = ${threads.userId})`}`;
}

/**
 * Archives a non-archived thread of the user; undefined when nothing was archived. This is what Delete chat does:
 * OwnBot keeps the history, and a remote agent is asked to drop its copy because the chat never opens again.
 */
export async function archiveThread(
  db: Db,
  input: { threadId: string; userId: string },
): Promise<Thread | undefined> {
  const now = new Date();
  return db.transaction(async (tx) => {
    const [thread] = await tx
      .update(threads)
      .set({ archivedAt: now, updatedAt: now })
      .where(
        and(
          eq(threads.id, input.threadId),
          eq(threads.userId, input.userId),
          isNull(threads.archivedAt),
          activeInboxGuard(),
          channelThreadGuard(),
        ),
      )
      .returning();
    // Archiving pauses the routines that wake in the thread; a person re-enables them.
    if (thread) {
      await pauseRoutines(tx, and(eq(schedules.userId, input.userId), eq(schedules.threadId, thread.id), eq(schedules.enabled, true))!, input.userId, "thread_archived");
      await stageRemoteConversationDeletion(tx, { userId: input.userId, botId: thread.botId, threadId: thread.id });
      await publishThreadChanges(tx, [thread.id]);
    }
    return thread;
  });
}

export async function deleteThread(
  db: Db,
  input: { threadId: string; userId: string },
): Promise<boolean> {
  const rows = await db
    .delete(threads)
    .where(and(eq(threads.id, input.threadId), eq(threads.userId, input.userId), activeInboxGuard(), channelThreadGuard()))
    .returning({ id: threads.id });
  return rows.length > 0;
}

/**
 * Locks the user's thread row for the rest of the transaction. Every write to a thread's event log
 * or message tree takes this lock first, so seq numbers and head_message_id updates of one thread
 * are serialized. Throws IsolationError when the thread is not the user's.
 */
export async function lockThreadForWrite(
  tx: DbTransaction,
  input: { threadId: string; userId: string },
): Promise<number> {
  const [row] = await tx
    .select({ resetSeq: threads.resetSeq })
    .from(threads)
    .where(and(eq(threads.id, input.threadId), eq(threads.userId, input.userId)))
    .for("update");
  if (!row) {
    throw new IsolationError(`user ${input.userId} has no access to thread ${input.threadId}`);
  }
  return row.resetSeq;
}
