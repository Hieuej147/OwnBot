import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { THREAD_MARKED_UNREAD_EVENT, THREAD_REPLY_EVENT, type ThreadHistoryResponse,
  type ThreadReadPosition, type ThreadReadStateBody } from "@ownbot/contracts";
import { publishChanges, type Db, type DbTransaction } from "../client.ts";
import { bots, events, messageSearchText, messages, notSetupMessage, threads, type Event, type Run, type Thread } from "../schema.ts";
import { insertEvents } from "./events.ts";
import { botAccessCondition } from "./host-access.ts";
import { channelThreadGuard } from "./threads.ts";

type Scope = { userId: string; threadId: string };
type Positions = Pick<Thread, "readSeq" | "replySeq" | "manualUnreadSeq" | "resetSeq">;
type ReadTarget = NonNullable<ThreadHistoryResponse["readTarget"]>;

export const unreadThread = sql<boolean>`greatest(${threads.replySeq}, ${threads.manualUnreadSeq}) > greatest(${threads.readSeq}, ${threads.resetSeq})`;

export function threadReadPosition(thread: Positions): ThreadReadPosition {
  const seq = Math.max(thread.replySeq, thread.manualUnreadSeq);
  return { seq, manualUnreadSeq: thread.manualUnreadSeq, unread: seq > Math.max(thread.readSeq, thread.resetSeq) };
}

function ownThread(scope: Scope) {
  return and(eq(threads.id, scope.threadId), eq(threads.userId, scope.userId));
}

function chatReadScope(scope: Scope) {
  return and(ownThread(scope), channelThreadGuard(), botAccessCondition(scope.userId));
}

export async function getChatReadPosition(db: Db, scope: Scope) {
  const [thread] = await db.select({
    replySeq: threads.replySeq, readSeq: threads.readSeq, manualUnreadSeq: threads.manualUnreadSeq, resetSeq: threads.resetSeq,
    target: sql<ReadTarget | null>`case when ${events.type} = ${THREAD_REPLY_EVENT} then ${events.payload} end`,
    runId: events.runId,
  }).from(threads).innerJoin(bots, eq(bots.id, threads.botId))
    .leftJoin(events, and(eq(events.threadId, threads.id), eq(events.seq, threads.replySeq)))
    .where(chatReadScope(scope));
  if (!thread) return;
  const readPosition = threadReadPosition(thread);
  return {
    readPosition,
    ...(thread.replySeq > thread.resetSeq && thread.target ? { readTarget: thread.target } : {}),
    ...(thread.replySeq > thread.resetSeq && thread.runId ? { replyRunId: thread.runId } : {}),
  };
}

async function appendReadEvent(tx: DbTransaction, scope: Scope, type: string, payload: ReadTarget | null = null) {
  const [event] = await insertEvents(tx, { threadId: scope.threadId, events: [{ type, payload }] });
  return event!.seq;
}

/** The caller holds the thread lock and publishes the content change in this transaction. */
export async function recordThreadReply(tx: DbTransaction, scope: Scope, target: ReadTarget) {
  const [chat] = await tx.select({ id: threads.id }).from(threads).where(and(ownThread(scope), channelThreadGuard()));
  if (!chat) return;
  const replySeq = await appendReadEvent(tx, scope, THREAD_REPLY_EVENT, target);
  await tx.update(threads).set({ replySeq }).where(ownThread(scope));
}

export async function recordTerminalReply(tx: DbTransaction, scope: Scope, run: Run, logged: readonly Event[]) {
  if (run.executionIntent?.compactContext || run.executionIntent?.taskReports?.notice) return;
  const terminal = logged.find((event) => event.type === "RUN_FINISHED" || event.type === "RUN_ERROR");
  if (!terminal) return;
  if (run.status !== "failed" && !await visibleReply(tx, scope, eq(messages.runId, run.id))) return;
  await tx.update(threads).set({ replySeq: sql`greatest(${threads.replySeq}, ${terminal.seq})` })
    .where(and(ownThread(scope), channelThreadGuard()));
}

async function visibleReply(tx: DbTransaction, scope: Scope, filter: SQL) {
  const [visible] = await tx.select({ id: messages.id }).from(messages)
    .innerJoin(threads, eq(threads.id, messages.threadId))
    .where(and(ownThread(scope), filter, eq(messages.contextSeq, threads.resetSeq),
      eq(messages.role, "assistant"), notSetupMessage(messages.content),
      sql`${messages.content}->>'subagentRunId' is null`,
      sql`(${messageSearchText(messages.content)} ~ '[^[:space:]]'
        or ${messages.content} #> '{attachments,0}' is not null
        or ${messages.content} #> '{surfaces,0}' is not null
        or ${messages.content}->'teachDraft' is not null)`))
    .orderBy(desc(messages.createdAt), desc(messages.id)).limit(1);
  return visible;
}

export async function recordStandaloneReply(tx: DbTransaction, scope: Scope, ids: string[]) {
  if (!ids.length) return;
  const reply = await visibleReply(tx, scope, inArray(messages.id, ids));
  if (reply) await recordThreadReply(tx, scope, { kind: "message", id: reply.id });
}

export async function updateThreadReadState(db: Db, scope: Scope, action: ThreadReadStateBody) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ thread: threads }).from(threads)
      .innerJoin(bots, eq(bots.id, threads.botId)).where(chatReadScope(scope)).for("update", { of: threads });
    if (!row) return undefined;
    const { thread } = row;
    const current = threadReadPosition(thread);
    const readThrough = Math.max(thread.readSeq, thread.resetSeq);
    if (action.action === "read" && action.seq > current.seq) return "past_end" as const;

    const updates: Partial<Positions> = {};
    if (action.action === "read") {
      if (action.seq <= readThrough) return current;
      updates.readSeq = action.seq;
    } else {
      if (thread.manualUnreadSeq > readThrough) return current;
      updates.manualUnreadSeq = await appendReadEvent(tx, scope, THREAD_MARKED_UNREAD_EVENT);
    }
    await tx.update(threads).set(updates).where(ownThread(scope));
    const position = threadReadPosition({ ...thread, ...updates });
    await publishChanges(tx, [
      { userIds: [scope.userId], change: { topic: "thread-read", id: scope.threadId, position } },
      // thread-read names no bot, so a client without this chat cached learns a bot's unread count changed from here.
      ...(position.unread !== current.unread ? [{ userIds: [scope.userId], change: { topic: "bots" as const } }] : []),
    ]);
    return position;
  });
}
