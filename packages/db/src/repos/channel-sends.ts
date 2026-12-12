import { lockActorAccess } from "./actor-access.ts";
import { createHash } from "node:crypto";
import type { Bot } from "../schema.ts";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  addressedBots, backgroundJobKey, CHANNEL_TASK_OPEN_STATUSES, followUpKind, plainMentionText,
  type Attachment, type ChannelRoutingState, type ChannelTaskKind, type InitiatorKind, type JobReceipt, type RunLease,
} from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { bots, channelMessages, channelSends, channelTasks } from "../schema.ts";
import { activeMembers, type Channel, type ChannelMemberRow, type ChannelMessageRow, getChannelForUser, listChannelsForUser, lockChannel, publishChannelChange, writeChannelMessage } from "./channels.ts";
import type { ChannelTaskRow, ChannelTaskWithRequest } from "./channel-task-rows.ts";
import { isCurrentBackgroundJob, retireBackgroundJob, stageBackgroundJob } from "./job-outbox.ts";
import { hasRunLease } from "./run-fence.ts";

export type ChannelSendRow = typeof channelSends.$inferSelect;

export type SendChannelMessageResult =
  | { status: "created" | "replayed"; message: ChannelMessageRow; tasks: ChannelTaskWithRequest[]; routing: ChannelRoutingState }
  | { status: "not_found" | "channel_archived" | "reply_not_found" | "operation_conflict" | "lead_required" };

/** What one send was: its text and the message it replies to. A retry must match it. */
export function sendFingerprint(text: string, replyToMessageId: string | null): string {
  return `send:${createHash("sha256").update(JSON.stringify([text, replyToMessageId])).digest("hex")}`;
}
/** The fingerprint of a G02 assign, which the migration gave its send (0089). */
export function assignFingerprint(recipientBotId: string, text: string): string {
  return `assign:${recipientBotId}:${createHash("md5").update(text).digest("hex")}`;
}

/** The members that can take work now: local, not archived, in the order they joined. */
export async function eligibleMembers(db: Db | DbTransaction, channel: Pick<Channel, "id" | "userId">): Promise<ChannelMemberRow[]> {
  return (await activeMembers(db, channel.userId, [channel.id])).get(channel.id) ?? [];
}

/**
 * Writes tasks for `botIds` on one request message and stages their dispatch, in the caller's
 * transaction under the channel lock. Each bot gets one task per operation.
 */
export async function createChannelTasks(tx: DbTransaction, channel: Channel, request: ChannelMessageRow, botIds: readonly string[], options: {
  operationId: string; rootInitiator: InitiatorKind; kind?: ChannelTaskKind; parentTaskId?: string | null; requestedByBotId?: string | null;
  dependsOn?: readonly string[]; resources?: readonly string[];
}): Promise<ChannelTaskWithRequest[]> {
  const created: ChannelTaskWithRequest[] = [];
  for (const botId of botIds) {
    const [task] = await tx.insert(channelTasks).values({
      userId: channel.userId, channelId: channel.id, recipientBotId: botId, operationId: options.operationId,
      requestMessageId: request.id, requestSeq: request.seq, rootInitiator: options.rootInitiator, kind: options.kind ?? "request",
      parentTaskId: options.parentTaskId ?? null, requestedByBotId: options.requestedByBotId ?? null, dependsOn: [...(options.dependsOn ?? [])],
      resources: options.resources && [...options.resources],
    }).returning();
    await stageBackgroundJob(tx, { job: { name: "channel.task", payload: { userId: channel.userId, taskId: task!.id } }, availableAt: task!.createdAt });
    created.push({ ...task!, request });
  }
  return created;
}

async function tasksOf(tx: DbTransaction, channel: Channel, where: ReturnType<typeof and>): Promise<ChannelTaskRow[]> {
  return tx.select().from(channelTasks).where(and(eq(channelTasks.userId, channel.userId), eq(channelTasks.channelId, channel.id), where))
    .orderBy(asc(channelTasks.createdAt), asc(channelTasks.id));
}

/**
 * Who answers a person's message without a model, in priority order: the bots it addresses, the
 * work or the bot it replies to, a follow-up of open or stopped work, the only member. Null: the
 * lead decides, or nobody (a note).
 */
async function deterministicRoute(tx: DbTransaction, channel: Channel, eligible: readonly ChannelMemberRow[], text: string, replied: ChannelMessageRow | undefined): Promise<{ routing: ChannelRoutingState; botIds: string[] } | null> {
  const can = new Set(eligible.map((member) => member.botId));
  const keep = (ids: readonly string[]) => [...new Set(ids.filter((id) => can.has(id)))];
  const addressed = addressedBots(eligible, text);
  if (addressed.length > 0) return { routing: "addressed", botIds: addressed };
  if (replied) {
    // A reply to a request asks the bots that request asked; to an answer, the bot that answered.
    const asked = await tasksOf(tx, channel, eq(channelTasks.requestMessageId, replied.id));
    const answered = asked.length > 0 ? [] : await tasksOf(tx, channel, eq(channelTasks.resultMessageId, replied.id));
    const botIds = keep(asked.length > 0 ? asked.map((task) => task.recipientBotId)
      : answered.length > 0 ? answered.map((task) => task.recipientBotId)
      : replied.authorKind === "bot" && replied.kind === "message" ? [replied.authorBotId!] : []);
    if (botIds.length > 0) return { routing: "reply", botIds };
  }
  const follow = followUpKind(text);
  if (follow === "continue") {
    // The work a person stopped last: each bot of the newest request that has a stopped or failed task.
    const stopped = (await tasksOf(tx, channel, inArray(channelTasks.status, ["cancelled", "failed", "discarded"])))
      .filter((task) => task.status !== "discarded" || task.discardReason === "stopped");
    const newest = stopped.reduce<ChannelTaskRow | undefined>((found, task) => !found || task.requestSeq > found.requestSeq ? task : found, undefined);
    const resumed = stopped.filter((task) => task.requestMessageId === newest?.requestMessageId && can.has(task.recipientBotId));
    const botIds = keep(resumed.map((task) => task.recipientBotId));
    if (botIds.length > 0) {
      // The person dealt with that stopped work by asking again: it leaves the stopped work list.
      await tx.update(channelTasks).set({ settledAt: sql`clock_timestamp()` }).where(and(
        eq(channelTasks.userId, channel.userId), inArray(channelTasks.id, resumed.map((task) => task.id)),
      ));
      return { routing: "follow_up", botIds };
    }
  } else if (follow === "follow_up") {
    // A correction of work in progress: the open tasks, when they all answer one request.
    const open = await tasksOf(tx, channel, inArray(channelTasks.status, [...CHANNEL_TASK_OPEN_STATUSES]));
    const botIds = keep(open.map((task) => task.recipientBotId));
    if (open.length > 0 && new Set(open.map((task) => task.requestMessageId)).size === 1 && botIds.length > 0) return { routing: "follow_up", botIds };
  }
  if (eligible.length === 1) return { routing: "only_member", botIds: [eligible[0]!.botId] };
  return null;
}

/**
 * A person's message from the channel composer, with every task it starts, in one transaction
 * under the channel lock (message, send record, tasks and their jobs, or the lead's routing job).
 * A retry of the same operation returns what the first one made; other content is a conflict.
 */
export async function sendChannelMessage(db: Db, input: {
  userId: string; channelId: string; operationId: string; text: string; replyToMessageId: string | null;
}): Promise<SendChannelMessageResult> {
  const fingerprint = sendFingerprint(input.text, input.replyToMessageId);
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, input.userId, input.channelId);
    if (!channel) return { status: "not_found" };
    const [prior] = await tx.select().from(channelSends).where(and(
      eq(channelSends.userId, input.userId), eq(channelSends.channelId, channel.id), eq(channelSends.operationId, input.operationId),
    ));
    if (prior) {
      if (prior.fingerprint !== fingerprint) return { status: "operation_conflict" };
      const [message] = await tx.select().from(channelMessages).where(and(eq(channelMessages.userId, input.userId), eq(channelMessages.id, prior.messageId)));
      const tasks = await tasksOf(tx, channel, eq(channelTasks.requestMessageId, prior.messageId));
      return { status: "replayed", message: message!, tasks: tasks.map((task) => ({ ...task, request: message! })), routing: prior.routing };
    }
    if (channel.archivedAt) return { status: "channel_archived" };
    const [replied] = input.replyToMessageId ? await tx.select().from(channelMessages).where(and(
      eq(channelMessages.id, input.replyToMessageId), eq(channelMessages.channelId, channel.id), eq(channelMessages.userId, input.userId),
    )) : [];
    if (input.replyToMessageId && !replied) return { status: "reply_not_found" };
    const eligible = await eligibleMembers(tx, channel);
    const decided = await deterministicRoute(tx, channel, eligible, input.text, replied);
    const lead = channel.leadBotId && eligible.some((member) => member.botId === channel.leadBotId) ? channel.leadBotId : null;
    // With no direct recipient, a send needs an eligible lead.
    if (!decided && !lead) return { status: "lead_required" };
    const routing: ChannelRoutingState = decided?.routing ?? "lead_pending";
    const message = await writeChannelMessage(tx, channel, { kind: "person", userId: input.userId }, input.text, { replyToMessageId: replied?.id ?? null });
    if (!message) throw new Error("The channel owner could not write a message");
    const [send] = await tx.insert(channelSends).values({
      userId: input.userId, channelId: channel.id, operationId: input.operationId, fingerprint, messageId: message.id, routing,
    }).returning();
    const tasks = decided ? await createChannelTasks(tx, channel, message, decided.botIds, { operationId: input.operationId, rootInitiator: "person" }) : [];
    if (routing === "lead_pending") await stageBackgroundJob(tx, { job: { name: "channel.route", payload: { userId: input.userId, sendId: send!.id } }, availableAt: send!.createdAt });
    return { status: "created", message, tasks, routing };
  });
}

/** The send records of these messages, by message id. */
export async function channelSendsOf(db: Db | DbTransaction, userId: string, messageIds: readonly string[]): Promise<Map<string, ChannelSendRow>> {
  if (messageIds.length === 0) return new Map();
  const rows = await db.select().from(channelSends).where(and(eq(channelSends.userId, userId), inArray(channelSends.messageId, [...messageIds])));
  return new Map(rows.map((row) => [row.messageId, row]));
}

/** The tasks each of these request messages started, in the order they were made. */
export async function channelTasksOfMessages(db: Db | DbTransaction, userId: string, messageIds: readonly string[]): Promise<Map<string, ChannelTaskRow[]>> {
  const byMessage = new Map<string, ChannelTaskRow[]>();
  if (messageIds.length === 0) return byMessage;
  const rows = await db.select().from(channelTasks).where(and(eq(channelTasks.userId, userId), inArray(channelTasks.requestMessageId, [...messageIds])))
    .orderBy(asc(channelTasks.createdAt), asc(channelTasks.id));
  for (const row of rows) byMessage.set(row.requestMessageId, [...byMessage.get(row.requestMessageId) ?? [], row]);
  return byMessage;
}

/** Most recent messages, and their characters, that the lead's routing call reads. */
export const ROUTING_RECENT_MESSAGES = 12;
export const ROUTING_TEXT_CHARACTERS = 600;

/** What the lead reads to choose who answers: data only, never instructions. */
export interface ChannelRoutingInput {
  sendId: string;
  rootInitiator: InitiatorKind;
  channel: { id: string; name: string; instructions: string };
  lead: Pick<Bot, "name" | "modelId" | "provider" | "runtimeKind" | "runtimeEndpointUrl" | "remoteSurfaceEpoch"> & { botId: string };
  members: { botId: string; name: string; description: string }[];
  request: { id: string; text: string };
  recent: { author: string; text: string }[];
  openTasks: { botId: string; status: string; request: string }[];
}

/** The routing input of a send that waits for its lead; undefined when it no longer waits or the lead left. */
export async function loadChannelRouting(db: Db, scope: { userId: string; sendId: string }): Promise<ChannelRoutingInput | undefined> {
  const [send] = await db.select().from(channelSends).where(and(eq(channelSends.userId, scope.userId), eq(channelSends.id, scope.sendId)));
  if (!send || send.routing !== "lead_pending") return undefined;
  const channel = await getChannelForUser(db, { userId: scope.userId, channelId: send.channelId });
  if (!channel || channel.archivedAt || !channel.leadBotId) return undefined;
  const memberIds = channel.members.map((member) => member.botId);
  if (!memberIds.includes(channel.leadBotId)) return undefined;
  const memberBots = await db.select({ id: bots.id, name: bots.name, description: bots.description, modelId: bots.modelId, provider: bots.provider,
    runtimeKind: bots.runtimeKind, runtimeEndpointUrl: bots.runtimeEndpointUrl, remoteSurfaceEpoch: bots.remoteSurfaceEpoch }).from(bots)
    .where(and(eq(bots.userId, scope.userId), inArray(bots.id, memberIds)));
  const lead = memberBots.find((bot) => bot.id === channel.leadBotId)!;
  const [request] = await db.select().from(channelMessages).where(and(eq(channelMessages.userId, scope.userId), eq(channelMessages.id, send.messageId)));
  const recent = await db.select().from(channelMessages).where(and(
    eq(channelMessages.userId, scope.userId), eq(channelMessages.channelId, channel.id), eq(channelMessages.kind, "message"),
    sql`${channelMessages.seq} < ${request!.seq}`,
  )).orderBy(desc(channelMessages.seq)).limit(ROUTING_RECENT_MESSAGES);
  const open = await db.select({ botId: channelTasks.recipientBotId, status: channelTasks.status, request: channelMessages.text }).from(channelTasks)
    .innerJoin(channelMessages, and(eq(channelMessages.id, channelTasks.requestMessageId), eq(channelMessages.userId, channelTasks.userId)))
    .where(and(eq(channelTasks.userId, scope.userId), eq(channelTasks.channelId, channel.id), inArray(channelTasks.status, [...CHANNEL_TASK_OPEN_STATUSES])));
  const cut = (text: string) => plainMentionText(text).slice(-ROUTING_TEXT_CHARACTERS);
  return {
    sendId: send.id,
    rootInitiator: send.rootInitiator,
    channel: { id: channel.id, name: channel.name, instructions: channel.instructions },
    lead: { botId: lead.id, name: lead.name, modelId: lead.modelId, provider: lead.provider, runtimeKind: lead.runtimeKind,
      runtimeEndpointUrl: lead.runtimeEndpointUrl, remoteSurfaceEpoch: lead.remoteSurfaceEpoch },
    members: channel.members.map((member) => ({ botId: member.botId, name: member.name, description: (memberBots.find((bot) => bot.id === member.botId)?.description ?? "").slice(0, 400) })),
    request: { id: request!.id, text: plainMentionText(request!.text) },
    recent: recent.reverse().map((row) => ({ author: row.authorName ?? "Person", text: cut(row.text) })),
    openTasks: open.map((task) => ({ botId: task.botId, status: task.status, request: cut(task.request) })),
  };
}

/**
 * The lead's decision, applied once under the channel lock: a task for each chosen member that can
 * still take work, and one activity row from the lead that names them (none when it chose only
 * itself, whose answer shows who answers). `idle` makes the message a note, except that a member a
 * message names is asked anyway. A decision that cannot be read goes to the lead.
 */
export async function applyChannelRouting(db: Db, scope: { userId: string; sendId: string }, jobReceipt: JobReceipt, decision: { botIds: string[] } | "idle" | "failed"): Promise<void> {
  if (jobReceipt.userId !== scope.userId || jobReceipt.key !== backgroundJobKey({ name: "channel.route", payload: scope })) return;
  await db.transaction(async (tx) => {
    const [located] = await tx.select().from(channelSends).where(and(eq(channelSends.userId, scope.userId), eq(channelSends.id, scope.sendId)));
    const channel = located && await lockChannel(tx, scope.userId, located.channelId);
    if (!(await isCurrentBackgroundJob(tx, jobReceipt))) return;
    if (!await lockActorAccess(tx, scope.userId)) { await retireBackgroundJob(tx, jobReceipt); return; }
    const [send] = channel ? await tx.select().from(channelSends).where(and(eq(channelSends.userId, scope.userId), eq(channelSends.id, scope.sendId))).for("update") : [];
    if (channel && send?.routing === "lead_pending") {
      const eligible = await eligibleMembers(tx, channel);
      const can = new Set(eligible.map((member) => member.botId));
      const [message] = await tx.select().from(channelMessages).where(and(eq(channelMessages.userId, scope.userId), eq(channelMessages.id, send.messageId)));
      const lead = channel.leadBotId && can.has(channel.leadBotId) && channel.leadBotId !== message!.authorBotId ? channel.leadBotId : null;
      const mentioned = eligible.filter((member) => member.botId !== message!.authorBotId && plainMentionText(message!.text).toLowerCase().includes(`@${member.name.toLowerCase()}`)).map((member) => member.botId);
      const chosen = channel.archivedAt ? []
        : decision === "failed" ? (lead ? [lead] : [])
        : decision === "idle" ? mentioned
        : [...new Set(decision.botIds.filter((id) => can.has(id) && id !== message!.authorBotId))];
      const botIds = chosen.length > 0 || decision === "idle" || channel.archivedAt ? chosen : lead ? [lead] : [];
      if (botIds.length > 0) {
        await createChannelTasks(tx, channel, message!, botIds, { operationId: send.operationId, rootInitiator: send.rootInitiator, requestedByBotId: message!.authorBotId });
        if (lead && !(botIds.length === 1 && botIds[0] === lead)) {
          const names = botIds.map((id) => eligible.find((member) => member.botId === id)!.name);
          await writeChannelMessage(tx, channel, { kind: "bot", userId: scope.userId, botId: lead }, `Asked ${names.join(", ")} to answer.`, { kind: "activity", replyToMessageId: message!.id });
        }
      }
      await tx.update(channelSends).set({ routing: botIds.length > 0 ? "lead" : "note", updatedAt: sql`clock_timestamp()` }).where(eq(channelSends.id, send.id));
    }
    if (channel) await publishChannelChange(tx, channel);
    if (!(await retireBackgroundJob(tx, jobReceipt))) throw new Error("Channel routing job was replaced while routing");
  });
}

export type HandoffResult =
  | { status: "created" | "replayed"; message: ChannelMessageRow; tasks: ChannelTaskWithRequest[]; routing: ChannelRoutingState }
  | { status: "not_found" | "channel_archived" | "lead_required" | "operation_conflict" };

type HandoffInput = {
  userId: string; senderBotId: string; channelId: string; text: string; recipientAgentIds: readonly string[]; operationId: string;
  rootInitiator?: Exclude<InitiatorKind, "person">; attachments?: Attachment[]; lease?: RunLease;
};

function handoffRoute(channel: Channel, members: readonly ChannelMemberRow[], input: HandoffInput) {
  if (channel.archivedAt) return "channel_archived";
  const recipients = input.recipientAgentIds.map((id) => id.toLowerCase());
  if (recipients.some((id) => !members.some((member) => member.botId === id))) return "not_found";
  const eligible = members.filter((member) => member.botId !== input.senderBotId);
  const can = new Set(eligible.map((member) => member.botId));
  const named = [...new Set([...recipients.filter((id) => can.has(id)).sort(), ...addressedBots(eligible, input.text)])];
  if (named.length === 0 && !(channel.leadBotId && can.has(channel.leadBotId))) return "lead_required";
  return named;
}

/** Check the destination before reading a sender's files. The write checks again under lock. */
export async function checkChannelHandoff(db: Db, input: HandoffInput) {
  const channel = await getChannelForUser(db, input);
  if (!channel) return "not_found";
  const route = handoffRoute(channel, channel.members, input);
  return typeof route === "string" ? route : undefined;
}

/**
 * A local bot sends a request to a group of its owner: a message
 * under the bot's name, then the same routing as a person's message (the bots it names or addresses,
 * else the lead). A group with no lead refuses a request that names nobody. The sender never gets
 * its own request. The operation id comes from the tool call, so a retried call posts nothing twice.
 */
export async function handoffToChannel(db: Db, input: HandoffInput): Promise<HandoffResult> {
  const recipients = [...new Set(input.recipientAgentIds.map((id) => id.toLowerCase()))].sort();
  const rootInitiator = input.rootInitiator ?? "bot";
  // Keep the stored operation fingerprint compatible with existing handoffs.
  const fingerprint = `handoff:${createHash("sha256").update(JSON.stringify([
    input.text, recipients, ...(input.attachments?.length ? [input.attachments.map(({ artifactId }) => artifactId)] : []),
  ])).digest("hex")}`;
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, input.userId, input.channelId);
    if (!channel) return { status: "not_found" };
    const [prior] = await tx.select().from(channelSends).where(and(
      eq(channelSends.userId, input.userId), eq(channelSends.channelId, channel.id), eq(channelSends.operationId, input.operationId),
    ));
    if (prior) {
      if (prior.fingerprint !== fingerprint) return { status: "operation_conflict" };
      const [message] = await tx.select().from(channelMessages).where(and(eq(channelMessages.userId, input.userId), eq(channelMessages.id, prior.messageId)));
      if (message?.authorBotId !== input.senderBotId) return { status: "not_found" };
      const tasks = await tasksOf(tx, channel, eq(channelTasks.requestMessageId, prior.messageId));
      return { status: "replayed", message: message!, tasks: tasks.map((task) => ({ ...task, request: message! })), routing: prior.routing };
    }
    if (input.lease && !(await hasRunLease(tx, input.lease, { allowStop: false }))) return { status: "not_found" };
    const named = handoffRoute(channel, await eligibleMembers(tx, channel), input);
    if (typeof named === "string") return { status: named };
    const message = await writeChannelMessage(tx, channel, { kind: "bot", userId: input.userId, botId: input.senderBotId }, input.text, { handoff: true, attachments: input.attachments });
    if (!message) return { status: "not_found" };
    const routing: ChannelRoutingState = named.length > 0 ? "addressed" : "lead_pending";
    const [send] = await tx.insert(channelSends).values({ userId: input.userId, channelId: channel.id, operationId: input.operationId, fingerprint, messageId: message.id, routing, rootInitiator }).returning();
    const tasks = named.length > 0 ? await createChannelTasks(tx, channel, message, named, { operationId: input.operationId, rootInitiator, requestedByBotId: input.senderBotId }) : [];
    if (routing === "lead_pending") await stageBackgroundJob(tx, { job: { name: "channel.route", payload: { userId: input.userId, sendId: send!.id } }, availableAt: send!.createdAt });
    return { status: "created", message, tasks, routing };
  });
}

export async function readChannelHandoffReceipt(db: Db, scope: { userId: string; operationId: string }) {
  const [receipt] = await db.select({ channelId: channelSends.channelId, messageId: channelSends.messageId }).from(channelSends)
    .where(and(eq(channelSends.userId, scope.userId), eq(channelSends.operationId, scope.operationId)));
  return receipt;
}

export async function listChannelsForBot(db: Db, scope: { userId: string; archived?: boolean }) {
  const { channels } = await listChannelsForUser(db, scope);
  return channels.map((channel) => ({
    id: channel.id, name: channel.name, instructions: channel.instructions.slice(0, 300), leadAgentId: channel.leadBotId,
    members: channel.members.map(({ botId, name }) => ({ agentId: botId, name })),
  }));
}

/**
 * A group routine's fire: its prompt is posted to the group as a request
 * for the routine's bot, under the routine's name, with the routine as the root. A routine whose
 * earlier request still waits to start posts nothing (rakazo coalescing). Called under the routine's
 * row lock; takes the channel lock.
 */
export async function postRoutineRequest(tx: DbTransaction, input: {
  userId: string; channelId: string; operationId: string; coalesce: boolean;
  routine: { id: string; botId: string; name: string; prompt: string };
}): Promise<"posted" | "coalesced" | "channel_unavailable" | "recipient_unavailable"> {
  const channel = await lockChannel(tx, input.userId, input.channelId);
  if (!channel || channel.archivedAt) return "channel_unavailable";
  if (input.coalesce) {
    const [waiting] = await tx.select({ id: channelTasks.id }).from(channelTasks).where(and(
      eq(channelTasks.userId, input.userId), eq(channelTasks.channelId, channel.id), eq(channelTasks.status, "queued"),
      sql`${channelTasks.operationId} like ${`routine:${input.routine.id}:%`}`,
    )).limit(1);
    if (waiting) return "coalesced";
  }
  const members = await eligibleMembers(tx, channel);
  if (!members.some((member) => member.botId === input.routine.botId)) return "recipient_unavailable";
  const message = await writeChannelMessage(tx, channel, { kind: "person", userId: input.userId }, input.routine.prompt, { authorName: `Routine: ${input.routine.name}` });
  if (!message) return "channel_unavailable";
  await tx.insert(channelSends).values({
    userId: input.userId, channelId: channel.id, operationId: input.operationId, fingerprint: `routine:${input.routine.id}`,
    messageId: message.id, routing: "addressed", rootInitiator: "routine",
  });
  await createChannelTasks(tx, channel, message, [input.routine.botId], { operationId: input.operationId, rootInitiator: "routine" });
  return "posted";
}
