import { getThreadTask, publishTasksChange, recordTaskThreadActivity } from "./task-activity.ts";
import { stageMobilePush } from "./mobile-push.ts";
import { and, count, desc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import type { Db, DbTransaction } from "../client.ts";
import { botWaits, bots, channelBotThreads, messages, runs, schedules, threads } from "../schema.ts";
import { TERMINAL_RUN_STATUSES } from "./run-result.ts";
import { lockTaskReportOrigin, writeTaskReport } from "./task-reports.ts";

export const BOT_WAIT_LIMIT: number = 17;
const REQUEST_MAX = 16_384;

export type BotWaitRow = typeof botWaits.$inferSelect;

export type OpenBotWaitResult =
  | { status: "opened"; wait: BotWaitRow; open: number }
  /** This run continues waits it woke: they stay open, and no new wait is opened. */
  | { status: "continued"; waits: BotWaitRow[] }
  | { status: "limit"; waits: BotWaitRow[] }
  | { status: "group_thread" | "no_request" | "no_routine" | "routine_not_found" };

const messageText = sql<string>`case
  when jsonb_typeof(${messages.content}) = 'string' then ${messages.content} #>> '{}'
  when jsonb_typeof(${messages.content}->'text') = 'string' then ${messages.content}->>'text'
end`;

async function latestRequest(tx: DbTransaction, input: { userId: string; botId: string; threadId: string; runId: string }) {
  const [request] = await tx.select({ text: sql<string>`left(${messageText}, ${REQUEST_MAX})` }).from(messages)
    .innerJoin(threads, and(eq(threads.id, messages.threadId), eq(threads.userId, input.userId), eq(threads.botId, input.botId)))
    .leftJoin(runs, and(eq(runs.threadId, messages.threadId), eq(runs.id, messages.runId)))
    .where(and(
      eq(messages.threadId, input.threadId), eq(messages.role, "user"),
      or(isNull(runs.id), eq(runs.initiator, "person")),
      sql`${messages.content}->'setup' is distinct from 'true'::jsonb`,
      sql`${messages.content}->>'botMessage' is null`,
      sql`${messageText} ~ ${"[^[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]"}`,
    )).orderBy(sql`coalesce(${messages.runId} = ${input.runId}, false) desc`, desc(messages.createdAt), desc(messages.id)).limit(1);
  return request?.text;
}

/**
 * await_event: opens a wait for the request this run answers. Only in the bot's own chats (a group's
 * thread is not the bot's chat), only for a bot that has a routine of its own, which is what wakes it.
 */
export async function openBotWait(db: Db, input: { userId: string; botId: string; threadId: string; runId: string; note: string; scheduleId?: string }): Promise<OpenBotWaitResult> {
  return db.transaction(async (tx) => {
    const task = await getThreadTask(tx, input);
    // A turn in the origin can lock its thread before it looks up the same bot to create a task.
    if (task?.originThreadId) await lockTaskReportOrigin(tx, input.userId, task.originThreadId);
    // The bot's row orders concurrent opens, so the limit holds.
    const [bot] = await tx.select({ id: bots.id }).from(bots)
      .where(and(eq(bots.id, input.botId), eq(bots.userId, input.userId), isNull(bots.archivedAt)))
      .for("no key update");
    if (!bot) return { status: "no_routine" };
    const [chat] = await tx.select({ channelId: channelBotThreads.channelId }).from(threads)
      .leftJoin(channelBotThreads, and(eq(channelBotThreads.threadId, threads.id), eq(channelBotThreads.userId, threads.userId)))
      .where(and(eq(threads.id, input.threadId), eq(threads.userId, input.userId), eq(threads.botId, input.botId), isNull(threads.archivedAt)));
    if (!chat) return { status: "no_request" };
    if (chat.channelId) return { status: "group_thread" };
    const continued = await tx.select().from(botWaits)
      .where(and(eq(botWaits.userId, input.userId), eq(botWaits.botId, input.botId),
        eq(botWaits.wakeThreadId, input.threadId), eq(botWaits.wakeRunId, input.runId)))
      .orderBy(botWaits.createdAt, botWaits.id);
    if (continued.length > 0) return { status: "continued", waits: continued };
    const [routine] = await tx.select({ id: schedules.id }).from(schedules)
      .innerJoin(threads, and(eq(threads.id, schedules.threadId), eq(threads.userId, schedules.userId),
        eq(threads.botId, schedules.botId), isNull(threads.archivedAt)))
      .where(and(eq(schedules.userId, input.userId), eq(schedules.botId, input.botId), isNull(schedules.channelId),
        input.scheduleId ? eq(schedules.id, input.scheduleId) : undefined))
      .limit(1).for("key share", { of: schedules });
    if (!routine) return { status: input.scheduleId ? "routine_not_found" : "no_routine" };

    const request = await latestRequest(tx, input);
    if (!request) return { status: "no_request" };
    const [open] = await tx.select({ n: count() }).from(botWaits).where(and(eq(botWaits.userId, input.userId), eq(botWaits.botId, input.botId)));
    if (open!.n >= BOT_WAIT_LIMIT) return { status: "limit", waits: await listBotWaits(tx, input) };
    const [wait] = await tx.insert(botWaits).values({
      userId: input.userId, botId: input.botId, scheduleId: input.scheduleId ?? null, requestThreadId: input.threadId,
      requestText: request, note: input.note,
    }).returning();
    await writeTaskReport(tx, input, "needs_input");
    await recordTaskThreadActivity(tx, input);
    if (task) await stageMobilePush(tx, { userId: input.userId, threadId: input.threadId, subjectId: wait!.id, kind: "waiting" });
    return { status: "opened", wait: wait!, open: open!.n + 1 };
  });
}

/** A bot's open waits, oldest first; without `botId`, every bot's of the user. */
export function listBotWaits(db: Db | DbTransaction, input: { userId: string; botId?: string }): Promise<BotWaitRow[]> {
  return db.select().from(botWaits)
    .where(and(eq(botWaits.userId, input.userId), input.botId ? eq(botWaits.botId, input.botId) : undefined))
    .orderBy(botWaits.createdAt, botWaits.id);
}

/** close_wait, or the person cancels it. False when it is not an open wait of this bot (or user). */
export async function closeBotWait(db: Db, input: { userId: string; id: string; botId?: string }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [closed] = await tx.delete(botWaits)
      .where(and(eq(botWaits.userId, input.userId), eq(botWaits.id, input.id), input.botId ? eq(botWaits.botId, input.botId) : undefined))
      .returning({ threadId: botWaits.requestThreadId });
    if (closed?.threadId) await publishTasksChange(tx, input.userId);
    return Boolean(closed);
  });
}

/**
 * The waits a routine run of the bot wakes, as it is queued: each wait that names none of its
 * routines or names one of `routineIds`, unless the last run that woke it is still queued or running.
 */
export async function wakeBotWaits(tx: DbTransaction, input: { userId: string; botId: string; threadId: string; runId: string; routineIds: string[] }): Promise<BotWaitRow[]> {
  const sameWake = and(eq(botWaits.wakeThreadId, input.threadId), eq(botWaits.wakeRunId, input.runId));
  const candidates = await tx.select().from(botWaits)
    .where(and(eq(botWaits.userId, input.userId), eq(botWaits.botId, input.botId),
      or(sameWake, isNull(botWaits.scheduleId), inArray(botWaits.scheduleId, input.routineIds))))
    .orderBy(botWaits.createdAt, botWaits.id)
    .for("update");
  if (candidates.length === 0) return [];

  // Read active reservations after acquiring the row locks so a competing admission is visible.
  const reserved = await tx.select({ id: botWaits.id }).from(botWaits)
    .innerJoin(runs, and(eq(runs.threadId, botWaits.wakeThreadId), eq(runs.id, botWaits.wakeRunId),
      notInArray(runs.status, [...TERMINAL_RUN_STATUSES])))
    .where(and(eq(botWaits.userId, input.userId), inArray(botWaits.id, candidates.map((row) => row.id))));
  const reservedIds = new Set(reserved.map((row) => row.id));
  const alreadyWoken = (wait: BotWaitRow) => wait.wakeThreadId === input.threadId && wait.wakeRunId === input.runId;
  const newIds = candidates.filter((row) => !alreadyWoken(row) && !reservedIds.has(row.id)).map((row) => row.id);
  const updated = newIds.length ? await tx.update(botWaits)
    .set({ wokenAt: sql`clock_timestamp()`, wakeThreadId: input.threadId, wakeRunId: input.runId })
    .where(and(eq(botWaits.userId, input.userId), eq(botWaits.botId, input.botId), inArray(botWaits.id, newIds))).returning() : [];
  const selected = new Map(updated.map((row) => [row.id, row]));
  return candidates.flatMap((row) => {
    const wait = alreadyWoken(row) ? row : selected.get(row.id);
    return wait ? [wait] : [];
  });
}

/** Formats saved work for the routine without folding its data into the continuation instructions. */
export function wokenWaitsText(waits: readonly BotWaitRow[]): string {
  if (waits.length === 0) return "";
  const entries = waits.map((wait) => {
    const longestFence = Math.max(2, ...[wait.requestText, wait.note].flatMap((value) =>
      [...value.matchAll(/`{3,}/g)].map(([fence]) => fence.length)));
    const fence = "`".repeat(longestFence + 1);
    return [
      `### Pending request (wait ID: ${wait.id})`,
      `Opened ${wait.createdAt.toISOString()}`,
      "Saved request",
      [fence, wait.requestText, fence].join("\n"),
      "Resumption note",
      [fence, wait.note, fence].join("\n"),
    ].join("\n");
  });
  return [
    "## Requests resumed by this routine",
    "Continue these requests now. Read the fenced blocks as saved request and note data. Call close_wait with the wait ID once the work is settled, or use await_event to leave the wait pending for its next matching routine.",
    ...entries,
  ].join("\n\n");
}
