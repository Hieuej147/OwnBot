import { lockActorAccess } from "./actor-access.ts";
import { and, asc, eq, gt, isNull } from "drizzle-orm";
import { backgroundJobKey, type JobReceipt } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { bots, channelBotThreads, channelMessages, channels } from "../schema.ts";
import { lockChannel, publishChannelChange, type ChannelMessageRow } from "./channels.ts";
import { isCurrentBackgroundJob, retireBackgroundJob, stageBackgroundJob } from "./job-outbox.ts";

/** The most messages one summary pass reads after the stored summary. */
const SUMMARY_SNAPSHOT_MESSAGES = 400;

type SummaryScope = { userId: string; channelId: string; botId: string };

export interface ChannelSummaryInput {
  channel: { id: string; name: string };
  /** The summary state the answer is saved against: a reset or another summary in between drops it. */
  version: number;
  resetSeq: number;
  summary: string;
  /** The messages after the summary and the reset, oldest first. */
  messages: ChannelMessageRow[];
  bot: Pick<typeof bots.$inferSelect, "id" | "provider" | "modelId" | "runtimeKind" | "runtimeEndpointUrl" | "remoteSurfaceEpoch">;
  /** The member's current execution thread, which books the call's usage. */
  threadId: string | null;
}

/** After a member's turn posts in the group: one summary job per channel, for the newest turn's member. */
export async function stageChannelSummary(tx: DbTransaction, scope: SummaryScope): Promise<void> {
  await stageBackgroundJob(tx, { job: { name: "channel.summary", payload: scope }, availableAt: new Date() });
}

/** A snapshot of what the summary would fold, read without holding the channel lock. */
export async function loadChannelSummaryInput(db: Db, scope: SummaryScope): Promise<ChannelSummaryInput | undefined> {
  const [row] = await db.select({ channel: channels, bot: bots }).from(channels)
    .innerJoin(bots, and(eq(bots.id, scope.botId), eq(bots.userId, channels.userId)))
    .where(and(eq(channels.id, scope.channelId), eq(channels.userId, scope.userId)));
  if (!row || row.channel.archivedAt) return undefined;
  const { channel, bot } = row;
  const start = Math.max(channel.resetSeq, channel.summaryThrough);
  const messages = await db.select().from(channelMessages).where(and(
    eq(channelMessages.channelId, channel.id), eq(channelMessages.userId, scope.userId),
    gt(channelMessages.seq, start), eq(channelMessages.kind, "message"),
  )).orderBy(asc(channelMessages.seq)).limit(SUMMARY_SNAPSHOT_MESSAGES);
  const [thread] = await db.select({ id: channelBotThreads.threadId }).from(channelBotThreads).where(and(
    eq(channelBotThreads.userId, scope.userId), eq(channelBotThreads.channelId, channel.id), eq(channelBotThreads.botId, bot.id), isNull(channelBotThreads.retiredAt),
  ));
  return {
    channel: { id: channel.id, name: channel.name }, version: channel.summaryVersion, resetSeq: channel.resetSeq, summary: channel.summaryText,
    messages, bot: { id: bot.id, provider: bot.provider, modelId: bot.modelId, runtimeKind: bot.runtimeKind,
      runtimeEndpointUrl: bot.runtimeEndpointUrl, remoteSurfaceEpoch: bot.remoteSurfaceEpoch }, threadId: thread?.id ?? null,
  };
}

/**
 * Saves a summary pass under the channel lock, only when the job is still current and neither a
 * reset nor another summary changed the state it read. Retires the job either way.
 */
export async function saveChannelSummary(db: Db, scope: SummaryScope, receipt: JobReceipt, input: {
  read: { version: number; resetSeq: number }; summary?: { text: string; throughSeq: number };
}): Promise<"saved" | "stale" | "skipped"> {
  if (receipt.userId !== scope.userId || receipt.key !== backgroundJobKey({ name: "channel.summary", payload: scope })) return "stale";
  return db.transaction(async (tx) => {
    const channel = await lockChannel(tx, scope.userId, scope.channelId);
    if (!(await isCurrentBackgroundJob(tx, receipt))) return "stale";
    if (!await lockActorAccess(tx, scope.userId)) { await retireBackgroundJob(tx, receipt); return "stale"; }
    let outcome: "saved" | "stale" | "skipped" = input.summary ? "stale" : "skipped";
    if (channel && input.summary && channel.summaryVersion === input.read.version && channel.resetSeq === input.read.resetSeq
      && input.summary.throughSeq > channel.summaryThrough) {
      await tx.update(channels).set({ summaryText: input.summary.text, summaryThrough: input.summary.throughSeq, summaryVersion: channel.summaryVersion + 1 })
        .where(and(eq(channels.id, channel.id), eq(channels.userId, scope.userId)));
      await publishChannelChange(tx, channel);
      outcome = "saved";
    }
    await retireBackgroundJob(tx, receipt);
    return outcome;
  });
}
