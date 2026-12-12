import { botAccessCondition } from "./host-access.ts";
import { and, desc, eq, gte, gt, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { PROVIDER_ACTIVITY_TOOL } from "@ownbot/contracts";
import { type Db, type DbTransaction, inReadOnlyTransaction } from "../client.ts";
import { bots, events, messageConversationText, messageSearchVector, messages, notSetupMessage, runInterrupts, runs, threads } from "../schema.ts";
import { expireThreadInterrupts } from "./begin-run.ts";
import { insertEvents } from "./events.ts";
import { channelThreadGuard } from "./threads.ts";
import { scheduleRetiringMemoryReview } from "./memory-review.ts";

interface HistoryScope {
  userId: string;
  botId: string;
}

function ownChat(scope: HistoryScope, threadId?: string) {
  return and(eq(threads.userId, scope.userId), eq(threads.botId, scope.botId), isNull(threads.archivedAt),
    channelThreadGuard(), threadId ? eq(threads.id, threadId) : undefined);
}

const searchQuery = (query: string) => sql`plainto_tsquery('simple'::regconfig, normalize(${query}::text, NFC))`;
const text = messageConversationText(messages.content).mapWith(String);
const currentMessage = () => and(eq(messages.threadId, threads.id), eq(messages.contextSeq, threads.resetSeq),
  inArray(messages.role, ["user", "assistant"]), notSetupMessage(messages.content), sql`${text} <> ''`);
const summary = {
  threadId: threads.id,
  title: sql<string | null>`case when ${threads.resetSeq} = 0 or ${threads.titleSource} = 'user' then ${threads.title} end`,
};
const entry = {
  threadId: threads.id, messageId: messages.id, role: messages.role, createdAt: messages.createdAt, text,
};

interface SearchScope extends HistoryScope {
  threadId?: string;
  after?: Date;
  limit: number;
}

export async function listActiveHistoryChats(db: Db, input: SearchScope) {
  const activity = sql<Date>`max(${messages.createdAt})`.mapWith(messages.createdAt);
  return db.select({ ...summary, updatedAt: activity }).from(threads)
    .innerJoin(messages, currentMessage())
    .where(and(ownChat(input, input.threadId), input.after ? gte(messages.createdAt, input.after) : undefined))
    .groupBy(threads.id).orderBy(desc(activity), desc(threads.id)).limit(input.limit);
}

export async function searchChatHistory(db: Db, input: SearchScope & { currentThreadId: string; query: string }) {
  return db.select(entry).from(messages).innerJoin(threads, currentMessage())
    .where(and(ownChat(input, input.threadId), sql`${messageSearchVector(messages.content)} @@ ${searchQuery(input.query)}`,
      input.after ? gte(messages.createdAt, input.after) : undefined))
    .orderBy(sql`${threads.id} = ${input.currentThreadId} desc`, desc(messages.createdAt), desc(threads.id), desc(messages.id))
    .limit(input.limit);
}

/** Search candidates whose text was redacted must still match after removing secrets. */
export async function matchesHistoryQuery(db: Db, query: string, visibleText: string): Promise<boolean> {
  const [row] = await db.execute<{ matches: boolean }>(sql`
    select to_tsvector('simple'::regconfig, normalize(${visibleText}::text, NFC)) @@ ${searchQuery(query)} as matches
  `);
  return row?.matches ?? false;
}

// Exact timestamp and a fixed-size digest of the thread-local ID keep cursors small even for long IDs.
const anchorTime = sql<string>`${messages.createdAt}::text`;
const anchorId = sql<string>`encode(sha256(convert_to(${messages.id}, 'UTF8')), 'hex')`;
export interface HistoryAnchor { time: string; digest: string }

export async function readChatHistory(db: Db, input: HistoryScope & {
  threadId: string;
  messageId?: string;
  cursor?: { anchor: HistoryAnchor; resetSeq: number; offset?: number };
  limit: number;
}) {
  return inReadOnlyTransaction(db, async (tx) => {
    const ownership = ownChat(input, input.threadId);
    const [thread] = await tx.select({ resetSeq: threads.resetSeq }).from(threads).where(ownership);
    if (!thread) return { status: "not_found" } as const;
    if (input.cursor && input.cursor.resetSeq !== thread.resetSeq) return { status: "invalid_cursor" } as const;

    const selection = (query: DbTransaction) => query.select({ ...entry, anchor: { time: anchorTime, digest: anchorId } })
      .from(messages).innerJoin(threads, currentMessage());
    const anchor = input.cursor?.anchor;
    const [previous] = anchor ? await selection(tx)
      .where(and(ownership, sql`${messages.createdAt} = ${anchor.time}::timestamptz`, eq(anchorId, anchor.digest))).limit(1) : [];
    if (anchor && !previous) return { status: "invalid_cursor" } as const;
    if (previous && input.cursor?.offset !== undefined) {
      return { status: "ok", resetSeq: thread.resetSeq, rows: [previous] } as const;
    }
    const rows = await selection(tx).where(and(ownership,
      input.messageId === undefined ? undefined : eq(messages.id, input.messageId),
      previous ? sql`(${messages.createdAt}, ${messages.id}) < (${previous.anchor.time}::timestamptz, ${previous.messageId}::text)` : undefined,
    )).orderBy(desc(messages.createdAt), desc(messages.id)).limit(input.limit);
    return { status: "ok", resetSeq: thread.resetSeq, rows } as const;
  });
}

/** Recent step names only. Arguments, raw results, and reasoning stay in the event log. */
export async function listHistoryWorkSteps(db: Db, input: { userId: string; threadId: string; runId: string }) {
  const args = alias(events, "history_step_args");
  const toolName = sql`${events.payload}->>'toolCallName'`;
  // Native activities use a shared display tool. The first args frame carries the native tool name.
  const nativeName = sql`(select substring(${args.payload}->>'delta' from '^[{]"tool":"([[:alnum:]_./:-]{1,128})"')
    from ${events} as ${args} where ${args.threadId} = ${events.threadId} and ${args.runId} = ${events.runId}
    and ${args.seq} > ${events.seq} and ${args.type} = 'TOOL_CALL_ARGS'
    and ${args.payload}->>'toolCallId' = ${events.payload}->>'toolCallId'
    order by ${args.seq} limit 1)`;
  const name = sql<string | null>`case when ${toolName} = ${PROVIDER_ACTIVITY_TOOL}
    then coalesce(${nativeName}, 'Provider activity') else left(${toolName}, 128) end`;
  const rows = await db.select({ name }).from(events).innerJoin(threads, eq(threads.id, events.threadId))
    .where(and(eq(threads.userId, input.userId), eq(threads.id, input.threadId), gt(events.seq, threads.resetSeq),
      eq(events.type, "TOOL_CALL_START"), sql`${events.runId} <> ${input.runId}::uuid`))
    .orderBy(desc(events.seq)).limit(100);
  return rows.reverse().flatMap(({ name }) => name ? [name] : []);
}

/** Context changes share an owned, idle private thread lock with chat admission. */
export async function withIdleChatContext<T>(db: Db, input: { threadId: string; userId: string },
  write: (tx: DbTransaction, thread: typeof threads.$inferSelect) => Promise<T>) {
  return db.transaction(async (tx) => {
    const owned = and(eq(threads.id, input.threadId), eq(threads.userId, input.userId), channelThreadGuard());
    const [thread] = await tx.select().from(threads).where(owned).for("update");
    if (!thread) return { status: "not_found" } as const;
    if (thread.archivedAt) return { status: "thread_archived" } as const;

    await expireThreadInterrupts(tx, input);
    const [busy] = await tx.select({ id: runs.id }).from(runs)
      .innerJoin(threads, eq(threads.id, runs.threadId))
      .where(and(eq(threads.userId, input.userId), eq(runs.threadId, input.threadId), inArray(runs.status, ["queued", "leased", "running"]))).limit(1);
    const [pending] = await tx.select({ id: runInterrupts.id }).from(runInterrupts)
      .where(and(eq(runInterrupts.threadId, input.threadId), eq(runInterrupts.userId, input.userId), eq(runInterrupts.status, "pending"))).limit(1);
    if (busy || pending) return { status: "thread_busy" } as const;
    return await write(tx, thread);
  });
}

/** An idle private chat can start a new model context while keeping its transcript. */
export async function clearThreadContext(db: Db, input: { threadId: string; userId: string }) {
  return withIdleChatContext(db, input, async (tx, thread) => {
    const [marker] = await insertEvents(tx, {
      threadId: input.threadId,
      events: [{ type: "ownbot.context_cleared", payload: null }],
    });
    await tx.update(threads).set({ resetSeq: marker!.seq, memoryDelivered: null, contextCompaction: null })
      .where(and(eq(threads.id, input.threadId), eq(threads.userId, input.userId)));
    await scheduleRetiringMemoryReview(tx, { ...input, previousResetSeq: thread.resetSeq, resetSeq: marker!.seq });
    return { status: "cleared", resetSeq: marker!.seq, clearedAt: marker!.createdAt.toISOString() } as const;
  });
}

/** The latest clear is identified by the thread's reset sequence, even if it has no messages. */
export async function getThreadContextReset(db: Db | DbTransaction, input: { threadId: string; userId: string }) {
  const [marker] = await db.select({ resetSeq: events.seq, createdAt: events.createdAt }).from(threads)
    .innerJoin(events, and(eq(events.threadId, threads.id), eq(events.seq, threads.resetSeq), eq(events.type, "ownbot.context_cleared")))
    .where(and(eq(threads.id, input.threadId), eq(threads.userId, input.userId)));
  return marker && { resetSeq: marker.resetSeq, clearedAt: marker.createdAt.toISOString() };
}

export async function getThreadContextCompaction(db: Db, input: { threadId: string; userId: string }) {
  const [thread] = await db.select({
    state: threads.contextCompaction, archivedAt: threads.archivedAt, botArchivedAt: bots.archivedAt,
    provider: bots.provider, modelId: bots.modelId, runtimeKind: bots.runtimeKind,
  }).from(threads)
    .innerJoin(bots, and(eq(bots.id, threads.botId), botAccessCondition(input.userId)))
    .where(and(eq(threads.id, input.threadId), eq(threads.userId, input.userId), channelThreadGuard()));
  return thread;
}
