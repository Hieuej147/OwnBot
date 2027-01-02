import { and, asc, count, desc, eq, exists, getTableName, inArray, isNotNull, isNull, lt, sql, type AnyColumn } from "drizzle-orm";
import { CHANNEL_MEMBER_MAX } from "@ownbot/contracts";
import { publishChanges, type Db, type DbTransaction } from "../client.ts";
import { actorAccessCondition } from "./actor-access.ts";
import { bots, channelBotThreads, channelMembers, channelMessages, channels, channelTasks, users } from "../schema.ts";

export type Channel = typeof channels.$inferSelect;
export type ChannelMessageRow = typeof channelMessages.$inferSelect;
export type ChannelMemberRow = { botId: string; name: string; addedAt: Date };
export type ChannelWithMembers = Channel & { members: ChannelMemberRow[] };

/**
 * Who acts on a channel, always built by the server: the signed-in person, or one of their bots
 * from a run's server-owned context.
 */
export type ChannelActor = { kind: "person"; userId: string } | { kind: "bot"; userId: string; botId: string };

export type AddChannelMemberResult =
  | { status: "added" | "already_member" }
  | { status: "not_found" | "bot_archived" | "member_limit" };

/**
 * Locks the actor's channel row for update; undefined when the user has no such channel. Every
 * history write and membership change takes this lock first (channel tasks included).
 */
export async function lockChannel(tx: DbTransaction, userId: string, channelId: string): Promise<Channel | undefined> {
  const [row] = await tx.select().from(channels).where(and(eq(channels.id, channelId), eq(channels.userId, userId))).for("update");
  return row;
}

// Columns are written with their table: in a select list drizzle drops the table name, and an unqualified
// "id" or "user_id" inside the subquery would resolve to channel_messages instead of the outer channel.
const col = (column: AnyColumn) => sql`${sql.identifier(getTableName(column.table))}.${sql.identifier(column.name)}`;
const unreadChannel = sql<boolean>`exists (
  select 1 from ${channelMessages} where ${col(channelMessages.channelId)} = ${col(channels.id)}
    and ${col(channelMessages.userId)} = ${col(channels.userId)}
    and ${col(channelMessages.seq)} > ${col(channels.readSeq)}
    and ${col(channelMessages.authorKind)} = 'bot' and ${col(channelMessages.kind)} = 'message'
)`;

export async function countUnreadChannels(db: Db | DbTransaction, userId: string) {
  const [row] = await db.select({ unread: count() }).from(channels)
    .where(and(eq(channels.userId, userId), isNull(channels.archivedAt), unreadChannel));
  return row!.unread;
}

export async function getChannelReadPosition(db: Db | DbTransaction, userId: string, channelId: string) {
  const [row] = await db.select({ seq: channels.nextMessageSeq, readSeq: channels.readSeq, unread: unreadChannel })
    .from(channels).where(and(eq(channels.userId, userId), eq(channels.id, channelId)));
  return row;
}

export async function updateChannelReadState(db: Db, userId: string, channelId: string, seq: number) {
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, userId, channelId);
    if (!channel) return undefined;
    if (seq > channel.nextMessageSeq) return "past_end" as const;
    if (seq <= channel.readSeq) return getChannelReadPosition(tx, userId, channelId);
    await tx.update(channels).set({ readSeq: seq }).where(and(eq(channels.id, channelId), eq(channels.userId, userId)));
    const position = await getChannelReadPosition(tx, userId, channelId);
    if (position) await publishChanges(tx, [{ userIds: [userId], change: { topic: "channel-read", id: channelId, position } }]);
    return position;
  });
}

const eligibleMemberBot = isNull(bots.archivedAt);

/** Active members in the order they joined. Archived bots retain their membership row. */
export async function activeMembers(db: Db | DbTransaction, userId: string, channelIds: string[]): Promise<Map<string, ChannelMemberRow[]>> {
  const byChannel = new Map<string, ChannelMemberRow[]>(channelIds.map((id) => [id, []]));
  if (channelIds.length === 0) return byChannel;
  const rows = await db
    .select({ channelId: channelMembers.channelId, botId: channelMembers.botId, name: bots.name, addedAt: channelMembers.createdAt })
    .from(channelMembers)
    .innerJoin(bots, and(eq(bots.id, channelMembers.botId), eq(bots.userId, channelMembers.userId)))
    .where(and(eq(channelMembers.userId, userId), inArray(channelMembers.channelId, channelIds), eligibleMemberBot))
    .orderBy(asc(channelMembers.createdAt), asc(channelMembers.botId));
  for (const { channelId, ...member } of rows) byChannel.get(channelId)?.push(member);
  return byChannel;
}

/** The bot actor's row while it is an active member of the channel. */
export function findMemberBot(db: Db | DbTransaction, actor: Extract<ChannelActor, { kind: "bot" }>, channelId: string) {
  return db
    .select({ name: bots.name })
    .from(channelMembers)
    .innerJoin(bots, and(eq(bots.id, channelMembers.botId), eq(bots.userId, channelMembers.userId)))
    .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.userId, actor.userId), eq(channelMembers.botId, actor.botId), eligibleMemberBot))
    .limit(1);
}

export async function createChannel(db: Db, input: { userId: string; name: string; isolated?: boolean }): Promise<ChannelWithMembers> {
  const [row] = await db.insert(channels).values(input).returning();
  return { ...row!, members: [] };
}

export async function getChannelForUser(db: Db, input: { userId: string; channelId: string }): Promise<ChannelWithMembers | undefined> {
  const [row] = await db.select().from(channels).where(and(eq(channels.id, input.channelId), eq(channels.userId, input.userId))).limit(1);
  if (!row) return undefined;
  return { ...row, members: (await activeMembers(db, input.userId, [row.id])).get(row.id) ?? [] };
}

/** The user's channels, most recently changed first, keyset by (updated_at, id) like the thread list. */
export async function listChannelsForUser(
  db: Db,
  input: { userId: string; limit?: number; cursor?: string; archived?: boolean },
): Promise<{ channels: ChannelWithMembers[]; nextCursor: string | null }> {
  const query = db
    .select()
    .from(channels)
    .where(and(
      eq(channels.userId, input.userId),
      input.archived ? isNotNull(channels.archivedAt) : isNull(channels.archivedAt),
      input.cursor === undefined
        ? undefined
        : sql`(${channels.updatedAt}, ${channels.id}) < (select updated_at, id from ${channels} where id = ${input.cursor} and user_id = ${input.userId})`,
    ))
    .orderBy(desc(channels.updatedAt), desc(channels.id));
  const rows = await (input.limit === undefined ? query : query.limit(input.limit + 1));
  const page = rows.slice(0, input.limit ?? rows.length);
  const members = await activeMembers(db, input.userId, page.map((row) => row.id));
  return {
    channels: page.map((row) => ({ ...row, members: members.get(row.id) ?? [] })),
    nextCursor: rows.length > page.length ? page.at(-1)!.id : null,
  };
}

/**
 * Adds an active bot of the channel's owner. Adding a member twice changes nothing.
 * The channel row lock orders membership changes against posts, so a bot's post never commits
 * after the removal that took its place.
 */
export async function addChannelMember(db: Db, input: { userId: string; channelId: string; botId: string }): Promise<AddChannelMemberResult> {
  return db.transaction(async (tx) => {
    if (!await lockChannel(tx, input.userId, input.channelId)) return { status: "not_found" };
    const [bot] = await tx.select().from(bots).where(and(eq(bots.id, input.botId), eq(bots.userId, input.userId))).for("share");
    if (!bot) return { status: "not_found" };
    if (bot.archivedAt) return { status: "bot_archived" };
    const current = await tx.select({ botId: channelMembers.botId }).from(channelMembers)
      .innerJoin(bots, and(eq(bots.id, channelMembers.botId), eq(bots.userId, channelMembers.userId)))
      .where(and(eq(channelMembers.channelId, input.channelId), eq(channelMembers.userId, input.userId), isNull(bots.archivedAt)));
    if (current.some((member) => member.botId === input.botId)) return { status: "already_member" };
    if (current.length >= CHANNEL_MEMBER_MAX) return { status: "member_limit" };
    await tx.insert(channelMembers).values({ channelId: input.channelId, userId: input.userId, botId: input.botId });
    await tx.update(channels).set({ updatedAt: new Date() }).where(and(eq(channels.id, input.channelId), eq(channels.userId, input.userId)));
    return { status: "added" };
  });
}

/** Removes a member; false when the user has no such channel or the bot is not a member. Its messages keep their author. */
/**
 * Removes a member: its open work here stops. Each running task's run is returned for the
 * caller to stop; its queued tasks are discarded when their jobs run. False when nothing was removed.
 */
export async function removeChannelMember(db: Db, input: { userId: string; channelId: string; botId: string }): Promise<false | { stopRuns: { threadId: string; runId: string }[] }> {
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, input.userId, input.channelId);
    if (!channel) return false;
    const removed = await tx
      .delete(channelMembers)
      .where(and(eq(channelMembers.channelId, input.channelId), eq(channelMembers.userId, input.userId), eq(channelMembers.botId, input.botId)))
      .returning({ botId: channelMembers.botId });
    if (removed.length === 0) return false;
    // Removing the lead clears the lead: the channel then routes nothing by model.
    await tx.update(channels).set({ updatedAt: new Date(), leadBotId: sql`case when ${channels.leadBotId} = ${input.botId} then null else ${channels.leadBotId} end` })
      .where(and(eq(channels.id, input.channelId), eq(channels.userId, input.userId)));
    const running = await tx.select({ threadId: channelTasks.executionThreadId, runId: channelTasks.runId }).from(channelTasks).where(and(
      eq(channelTasks.userId, input.userId), eq(channelTasks.channelId, input.channelId), eq(channelTasks.recipientBotId, input.botId), eq(channelTasks.status, "admitted"),
    ));
    await publishChannelChange(tx, channel);
    return { stopRuns: running.map((row) => ({ threadId: row.threadId!, runId: row.runId! })) };
  });
}

export type UpdateChannelResult =
  | { status: "updated"; stopRuns: { threadId: string; runId: string }[] }
  | { status: "not_found" | "lead_not_member" };

/**
 * A person changes the channel: its name, instructions, lead, or archive state. A lead must be a
 * member that can take work. Archiving keeps every message and member; queued work is discarded at
 * dispatch, and each running task's run is returned for the caller to stop. Restore reopens it.
 */
export async function updateChannel(db: Db, input: {
  userId: string; channelId: string; name?: string; instructions?: string; isolated?: boolean; leadBotId?: string | null; archived?: boolean;
}): Promise<UpdateChannelResult> {
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, input.userId, input.channelId);
    if (!channel) return { status: "not_found" };
    if (input.leadBotId) {
      const members = (await activeMembers(tx, input.userId, [channel.id])).get(channel.id) ?? [];
      if (!members.some((member) => member.botId === input.leadBotId)) return { status: "lead_not_member" };
    }
    const archivedAt = input.archived === undefined ? channel.archivedAt : input.archived ? channel.archivedAt ?? new Date() : null;
    await tx.update(channels).set({
      isolated: input.isolated,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
      ...(input.leadBotId !== undefined ? { leadBotId: input.leadBotId } : {}),
      archivedAt, updatedAt: new Date(),
    }).where(and(eq(channels.id, channel.id), eq(channels.userId, input.userId)));
    const stopRuns = input.archived && !channel.archivedAt
      ? (await tx.select({ threadId: channelTasks.executionThreadId, runId: channelTasks.runId }).from(channelTasks).where(and(
        eq(channelTasks.userId, input.userId), eq(channelTasks.channelId, channel.id), eq(channelTasks.status, "admitted"),
      ))).map((row) => ({ threadId: row.threadId!, runId: row.runId! }))
      : [];
    await publishChannelChange(tx, channel);
    return { status: "updated", stopRuns };
  });
}

/**
 * Appends a message to the channel's history under its row lock, so `seq` follows commit order
 * with no gap. Only writes history: no run, job or delivery. Undefined when the actor may not write.
 */
export async function appendChannelMessage(
  db: Db,
  input: { actor: ChannelActor; channelId: string; text: string },
): Promise<ChannelMessageRow | undefined> {
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, input.actor.userId, input.channelId);
    return channel && writeChannelMessage(tx, channel, input.actor, input.text);
  });
}

/**
 * Writes one message under a channel lock the caller already holds. A bot writes only while it is
 * an active member, except for a handoff from an active local bot. The bot row stays share-locked until commit, ordering the write against an
 * archive or runtime change. The author name comes from the database, never from the caller.
 */
export async function writeChannelMessage(
  tx: DbTransaction, channel: Channel, actor: ChannelActor, text: string,
  options: { kind?: ChannelMessageRow["kind"]; replyToMessageId?: string | null; handoff?: boolean; authorName?: string; attachments?: ChannelMessageRow["attachments"]; sourceMessageIds?: string[] } = {},
): Promise<ChannelMessageRow | undefined> {
  if (channel.userId !== actor.userId) return undefined;
  const [authorBot] = actor.kind !== "bot" ? [] : options.handoff
    ? await tx.select({ name: bots.name }).from(bots).where(and(eq(bots.userId, actor.userId), eq(bots.id, actor.botId), eligibleMemberBot)).for("share")
    : await findMemberBot(tx, actor, channel.id).for("share", { of: bots });
  if (actor.kind === "bot" && !authorBot) return undefined;
  const author = actor.kind === "person"
    ? { authorKind: "person" as const, authorUserId: actor.userId, authorBotId: null, authorName: options.authorName ?? (await tx.select({ name: users.name }).from(users).where(eq(users.id, actor.userId)))[0]?.name ?? null }
    : { authorKind: "bot" as const, authorUserId: null, authorBotId: actor.botId, authorName: authorBot!.name };
  const seq = channel.nextMessageSeq + 1;
  const [row] = await tx.insert(channelMessages).values({ channelId: channel.id, userId: actor.userId, seq, ...author, text, kind: options.kind ?? "message", replyToMessageId: options.replyToMessageId ?? null, attachments: options.attachments, sourceMessageIds: options.sourceMessageIds }).returning();
  await tx.update(channels).set({ nextMessageSeq: seq, updatedAt: new Date() }).where(and(eq(channels.id, channel.id), eq(channels.userId, actor.userId)));
  await publishChannelChange(tx, channel);
  channel.nextMessageSeq = seq;
  return row;
}

/**
 * One page of history, oldest first: the `limit` messages before `before` (the newest when
 * omitted). Undefined when the actor may not read the channel.
 */
export async function listChannelMessages(
  db: Db,
  input: { actor: ChannelActor; channelId: string; before?: number; limit: number; visibleOnly?: boolean; messageId?: string },
): Promise<{ messages: ChannelMessageRow[]; olderCursor: number | null } | undefined> {
  const { actor } = input;
  const historyPage = db
    .select()
    .from(channelMessages)
    .where(and(
      eq(channelMessages.channelId, input.channelId),
      eq(channelMessages.userId, actor.userId),
      actor.kind === "bot" ? sql`${channelMessages.seq} > ${channels.resetSeq}` : undefined,
      input.before === undefined ? undefined : lt(channelMessages.seq, input.before),
      input.visibleOnly ? eq(channelMessages.kind, "message") : undefined,
      input.messageId === undefined ? undefined : eq(channelMessages.id, input.messageId),
    ))
    .orderBy(desc(channelMessages.seq))
    .limit(input.limit + 1)
    .as("history_page");
  // The membership check and the returned page use the same statement snapshot.
  const rows = await db
    .select()
    .from(channels)
    .leftJoinLateral(historyPage, sql`true`)
    .where(and(
      eq(channels.id, input.channelId),
      eq(channels.userId, actor.userId),
      actor.kind === "bot" ? exists(findMemberBot(db, actor, input.channelId)) : undefined,
    ))
    .orderBy(desc(historyPage.seq));
  if (rows.length === 0) return undefined;
  const messages = rows.flatMap(({ history_page: message }) => message ? [message] : []);
  const page = messages.slice(0, input.limit).reverse();
  return { messages: page, olderCursor: messages.length > input.limit ? page[0]!.seq : null };
}

/**
 * The person resets the group's context: a marker row starts the history members read,
 * the summary starts again under a new version (a summary still being written for the old one is
 * dropped), and each member's execution thread retires so its next task starts a new provider
 * session with no transcript. A run already going finishes in its old thread and still answers here.
 * The person still sees every message. A reset right after another changes nothing.
 */
export async function resetChannelContext(db: Db, userId: string, channelId: string): Promise<"ok" | "not_found" | "channel_archived"> {
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, userId, channelId);
    if (!channel) return "not_found";
    if (channel.archivedAt) return "channel_archived";
    if (channel.nextMessageSeq === channel.resetSeq) return "ok";
    const marker = await writeChannelMessage(tx, channel, { kind: "person", userId }, "Context reset", { kind: "context_reset" });
    if (!marker) throw new Error("Missing channel reset marker");
    await tx.update(channels).set({
      resetSeq: marker.seq, summaryThrough: marker.seq, summaryVersion: channel.summaryVersion + 1, summaryText: "",
    }).where(and(eq(channels.id, channelId), eq(channels.userId, userId)));
    await tx.update(channelBotThreads).set({ retiredAt: sql`clock_timestamp()` })
      .where(and(eq(channelBotThreads.channelId, channelId), eq(channelBotThreads.userId, userId), isNull(channelBotThreads.retiredAt)));
    return "ok";
  });
}

/** The channel owner is its only human reader. Channel members are bots. */
export async function publishChannelChange(tx: DbTransaction, channel: Pick<Channel, "id" | "userId">): Promise<void> {
  const recipients = await tx.select({ userId: channels.userId }).from(channels).where(and(
    eq(channels.id, channel.id), eq(channels.userId, channel.userId), actorAccessCondition(channel.userId),
  ));
  await publishChanges(tx, [{ userIds: recipients.map(({ userId }) => userId), change: { topic: "channel", id: channel.id } }]);
}
