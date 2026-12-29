import { createHash } from "node:crypto";
import { and, asc, desc, eq, getTableColumns, inArray, lt, max, sql } from "drizzle-orm";
import { A2uiWireSurfaceIdSchema } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { bots, messages, runs, threads, type Event, type Message } from "../schema.ts";
import { type ThreadEventInput, insertEvents } from "./events.ts";
import { type RunBatch, RunNotRunningError, lockRunStatus, logRunEvents } from "./run-batch.ts";
import { lockThreadForWrite } from "./threads.ts";
import { markChatMessageSteered } from "./chat-queue.ts";
import { insertArtifactVersions, type ArtifactVersionInput } from "./artifacts.ts";
import { publishThreadChanges } from "./thread-changes.ts";
import { recordStandaloneReply } from "./thread-read-state.ts";
import { ownedRun } from "./run-fence.ts";

export type MessageRole = "user" | "assistant" | "system" | "tool" | "reasoning";
const { contextSeq: _contextSeq, remoteSurfaceKey: _remoteSurfaceKey, remoteSurfaceWireId: _remoteSurfaceWireId, ...messageColumns } = getTableColumns(messages);
type MessageScope = { threadId: string; userId: string };

/** The display history reads one side of the reset boundary. Storage and export read all rows. */
export function loadHistoryMessages(db: DbTransaction, input: MessageScope, scope: "current" | "earlier"): Promise<Message[]> {
  return db.select(messageColumns).from(messages)
    .innerJoin(threads, eq(messages.threadId, threads.id))
    .where(and(eq(messages.threadId, input.threadId), eq(threads.userId, input.userId),
      scope === "earlier" ? lt(messages.contextSeq, threads.resetSeq) : eq(messages.contextSeq, threads.resetSeq)))
    .orderBy(asc(messages.createdAt), asc(messages.id));
}

export async function loadMessages(
  db: Db | DbTransaction,
  input: { threadId: string; userId: string; currentContext?: boolean },
): Promise<Message[]> {
  return db
    .select(messageColumns)
    .from(messages)
    .innerJoin(threads, eq(messages.threadId, threads.id))
    .where(and(eq(messages.threadId, input.threadId), eq(threads.userId, input.userId),
      input.currentContext ? eq(messages.contextSeq, threads.resetSeq) : undefined))
    .orderBy(asc(messages.createdAt), asc(messages.id));
}

/** Read the latest committed surface from its anchor, across the context reset boundary. */
export async function getThreadSurface(db: Db | DbTransaction, input: MessageScope & { surfaceId: string }) {
  const match = JSON.stringify({ surfaces: [{ surfaceId: input.surfaceId }] });
  const surface = sql<unknown>`jsonb_path_query_first(${messages.content}, '$.surfaces[*] ? (@.surfaceId == $id)',
      jsonb_build_object('id', ${input.surfaceId}::text))`;
  const [row] = await db.select({
    anchorMessageId: messages.id,
    currentContext: sql<boolean>`${messages.contextSeq} = ${threads.resetSeq}`,
    surface,
    key: messages.remoteSurfaceKey,
    wireId: messages.remoteSurfaceWireId,
    epoch: bots.remoteSurfaceEpoch,
    endpoint: bots.runtimeEndpointUrl,
  }).from(messages).innerJoin(threads, eq(messages.threadId, threads.id))
    .innerJoin(bots, eq(bots.id, threads.botId))
    .where(and(eq(messages.threadId, input.threadId), eq(threads.userId, input.userId), eq(messages.role, "assistant"),
      sql`${messages.content} @> ${match}::jsonb`))
    .orderBy(sql`(case when jsonb_typeof(${surface}->'revision') = 'number' then (${surface}->>'revision')::numeric end) desc nulls last`,
      desc(messages.createdAt), desc(messages.id)).limit(1);
  if (!row) return undefined;
  const { key, wireId, epoch, endpoint, ...result } = row;
  const id = A2uiWireSurfaceIdSchema.safeParse(wireId);
  return { ...result, ...(result.currentContext && id.success && endpoint && key === remoteSurfaceAliasKey(epoch, endpoint, id.data)
    ? { remoteSurfaceWireId: id.data } : {}) };
}

export function remoteSurfaceAliasKey(epoch: number, endpoint: string, wireId: string) {
  return createHash("sha256").update(JSON.stringify([epoch, endpoint, wireId])).digest("hex");
}

export type RemoteSurfaceKey = { key: string; botId: string; epoch: number; endpointUrl: string };
export type RemoteSurfaceBinding = RemoteSurfaceKey & { anchorMessageId: string; wireId: string };

export async function getRemoteThreadSurface(db: Db, scope: MessageScope, alias: RemoteSurfaceKey) {
  const surface = sql<unknown>`jsonb_path_query_first(${messages.content}, '$.surfaces[*] ? (@.toolCallId == $anchor)',
      jsonb_build_object('anchor', ${messages.id}))`;
  const [row] = await db.select({ surface, anchorMessageId: messages.id }).from(messages)
    .innerJoin(threads, eq(threads.id, messages.threadId))
    .innerJoin(bots, eq(bots.id, threads.botId))
    .where(and(eq(threads.id, scope.threadId), eq(threads.userId, scope.userId),
      eq(bots.id, alias.botId), eq(bots.runtimeEndpointUrl, alias.endpointUrl), eq(bots.remoteSurfaceEpoch, alias.epoch),
      eq(messages.contextSeq, threads.resetSeq), eq(messages.role, "assistant"), eq(messages.remoteSurfaceKey, alias.key)))
    .limit(1);
  return row;
}

export interface MessageToAppend {
  id: string;
  role: MessageRole;
  content: unknown;
  runId?: string | null;
}

/** A message a write inserted, with the parent it was given. */
export interface LinkedMessage {
  id: string;
  parentId: string | null;
}

export interface AppendMessagesInput {
  threadId: string;
  userId: string;
  /**
   * The run's cursor: the thread head when the run started, then its last inserted message. The
   * first inserted message hangs off it, each next one off the message inserted before it.
   */
  parentId: string | null;
  messages: readonly MessageToAppend[];
  /** Shared by the first message and the events; moved forward if the thread already has a later message. */
  createdAt: Date;
  /** Events logged in the same transaction, after the messages, built from what was inserted. */
  events?: (inserted: readonly LinkedMessage[]) => ThreadEventInput[];
  /** An owned page referenced by this message's events. Its blob has already been staged. */
  artifact?: ArtifactVersionInput;
  remoteSurface?: RemoteSurfaceBinding;
  /**
   * The run writing: the write happens only while it is running (else RunNotRunningError and
   * nothing is written), its pending frames are logged before `events`, and the content of the
   * run's messages they touch is rebuilt (appendRunBatch).
   */
  batch?: RunBatch & { runId: string; chatSteerId?: string; linkExecutionInput?: true };
}

/**
 * Inserts messages as a chain under `parentId` and makes the last inserted one the thread head,
 * then logs the events, in one transaction holding the thread row lock. A message id already in
 * the thread (a replayed client id) inserts nothing and leaves parent and head unchanged.
 */
export async function appendMessages(
  db: Db | DbTransaction,
  input: AppendMessagesInput,
): Promise<{ inserted: LinkedMessage[]; createdAt: Date; events: Event[] }> {
  return db.transaction(async (tx) => {
    const contextSeq = await lockThreadForWrite(tx, input);
    const { batch } = input;
    if (batch) {
      const current = await lockRunStatus(tx, { threadId: input.threadId, runId: batch.runId, lease: batch.lease });
      if (current !== "running") throw new RunNotRunningError(batch.runId, current);
    }
    const createdAt = await nextMessageTime(tx, input.threadId, input.createdAt);
    const inserted: LinkedMessage[] = [];
    const standaloneReplies: string[] = [];
    let addedOutsideRun = false;
    let parentId = input.parentId;
    for (const [index, message] of input.messages.entries()) {
      const rows = await tx
        .insert(messages)
        .values({
          id: message.id,
          threadId: input.threadId,
          parentId,
          role: message.role,
          content: message.content,
          runId: message.runId ?? null,
          contextSeq,
          // Keeps the (created_at, id) read order equal to the insert order.
          createdAt: new Date(createdAt.getTime() + index),
        })
        .onConflictDoNothing({ target: [messages.threadId, messages.id] })
        .returning({ id: messages.id });
      if (rows.length === 0) continue;
      if (message.runId == null) addedOutsideRun = true;
      if (message.runId == null && message.role === "assistant") standaloneReplies.push(message.id);
      inserted.push({ id: message.id, parentId });
      parentId = message.id;
    }
    const head = inserted.at(-1);
    if (head) {
      await tx
        .update(threads)
        .set({ headMessageId: head.id, updatedAt: sql`now()` })
        .where(eq(threads.id, input.threadId));
    }
    const own = input.events?.(inserted) ?? [];
    if (input.artifact) {
      const [saved] = await insertArtifactVersions(tx, input.userId, [input.artifact]);
      if (saved?.id !== input.artifact.id || saved?.storageKey !== input.artifact.storageKey) {
        throw new Error("The page artifact does not match the surface reference.");
      }
    }
    if (batch?.chatSteerId && inserted.some(({ id }) => id === batch.chatSteerId)) {
      await markChatMessageSteered(tx, { ...input, runId: batch.runId, id: batch.chatSteerId });
    }
    const logged = batch
      ? await logRunEvents(tx, {
          threadId: input.threadId,
          userId: input.userId,
          runId: batch.runId,
          events: [...batch.pending.map((event) => ({ ...event, runId: batch.runId })), ...own],
          project: batch.project,
          projectSinceSeq: batch.projectSinceSeq,
          createdAt,
        })
      : await insertEvents(tx, { threadId: input.threadId, events: own, createdAt });
    if (batch?.linkExecutionInput && batch.lease) {
      // Recovery can reuse this envelope only once the input and its actual accepted IDs commit.
      const scope = ownedRun(batch.lease);
      const [row] = await tx.select({ intent: runs.executionIntent }).from(runs).where(scope);
      if (row?.intent && !row.intent.admitted) {
        const accepted = new Set(inserted.map(({ id }) => id));
        await tx.update(runs).set({ executionIntent: {
          ...row.intent, admitted: true, userMessages: row.intent.userMessages.filter(({ id }) => accepted.has(id)),
        } }).where(scope);
      }
    }
    if (input.remoteSurface) {
      if (!batch) throw new Error("Remote surface binding requires a running lease.");
      const alias = input.remoteSurface;
      const wireId = A2uiWireSurfaceIdSchema.safeParse(alias.wireId);
      const [bound] = await tx.update(messages).set({ remoteSurfaceKey: alias.key, remoteSurfaceWireId: wireId.success ? wireId.data : null }).where(and(
        eq(messages.threadId, input.threadId), eq(messages.contextSeq, contextSeq),
        eq(messages.id, alias.anchorMessageId), eq(messages.role, "assistant"),
        eq(messages.runId, batch.runId),
        sql`exists (select 1 from ${threads} join ${bots} on ${bots.id} = ${threads.botId}
          where ${threads.id} = ${messages.threadId} and ${threads.userId} = ${input.userId}
            and ${bots.id} = ${alias.botId} and ${bots.runtimeEndpointUrl} = ${alias.endpointUrl}
            and ${bots.remoteSurfaceEpoch} = ${alias.epoch})`,
      )).returning({ id: messages.id });
      if (!bound) throw new Error("Remote surface scope changed before commit.");
    }
    await recordStandaloneReply(tx, input, standaloneReplies);
    if (addedOutsideRun) await publishThreadChanges(tx, [input.threadId]);
    return { inserted, createdAt, events: logged };
  });
}

/**
 * Messages are read in (created_at, id) order and JavaScript dates only have millisecond
 * precision, so a message written in the same millisecond as the thread's latest one could sort
 * before it. Returns `requested`, or 1 ms after the thread's latest message when that is not
 * earlier; the caller holds the thread row lock.
 */
async function nextMessageTime(
  tx: DbTransaction,
  threadId: string,
  requested: Date,
): Promise<Date> {
  const [row] = await tx
    .select({ latest: max(messages.createdAt) })
    .from(messages)
    .where(eq(messages.threadId, threadId));
  const latest = row?.latest;
  if (latest && latest.getTime() >= requested.getTime()) return new Date(latest.getTime() + 1);
  return requested;
}

export async function deleteMessagesByIds(
  db: Db,
  input: { threadId: string; ids: string[] },
): Promise<number> {
  if (input.ids.length === 0) return 0;
  const rows = await db
    .delete(messages)
    .where(and(eq(messages.threadId, input.threadId), inArray(messages.id, input.ids)))
    .returning({ id: messages.id });
  return rows.length;
}

export async function countMessages(
  db: Db,
  input: { threadId: string },
): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(messages)
    .where(eq(messages.threadId, input.threadId));
  return row?.count ?? 0;
}
