import { lockActorAccess } from "./actor-access.ts";
import { and, asc, desc, eq, lt, sql } from "drizzle-orm";
import type { RoutineHookPayload } from "@ownbot/contracts";
import type { Db } from "../client.ts";
import { botHookDeliveries, botIntegrations, bots, routineHookFailures, routineTasks, runs, scheduleFires, schedules, threads, users } from "../schema.ts";
import { queueRoutineExecution } from "./execution-intents.ts";
import { insertAuditEvent } from "./audit.ts";
import { combinedInboundPrompt } from "./inbound-prompt.ts";
import { countWaitingRoutine, reserveInboundQuota } from "./inbound-limits.ts";
import { botHookActorCondition, hasActiveBotAccess } from "./host-access.ts";

export type HookProvider = "webhook" | "github";
export const BOT_HOOK_PER_MINUTE = 30;
export const BOT_HOOK_USER_PER_MINUTE = 60;
export const BOT_HOOK_MAX_WAITING = 50;
export const BOT_HOOK_FAILURES_PER_MINUTE = 30;
const clockOf = (now?: Date) => now ? sql`${now.toISOString()}::timestamptz` : sql`clock_timestamp()`;
const minuteOf = (now: Date) => new Date(Math.floor(now.getTime() / 60_000) * 60_000);

/** Credential lookup only: no owner/binding is trusted until HMAC verification. */
export async function findBotIntegration(db: Db, botId: string, provider: HookProvider) {
  const [row] = await db.select({ integration: botIntegrations, archivedAt: bots.archivedAt, runtimeKind: bots.runtimeKind }).from(botIntegrations)
    .innerJoin(bots, and(eq(bots.id, botIntegrations.botId), eq(bots.userId, botIntegrations.userId)))
    .where(and(eq(botIntegrations.botId, botId), eq(botIntegrations.provider, provider)));
  return row && !row.archivedAt ? row.integration : undefined;
}

export async function listBotIntegrations(db: Db, userId: string, botId: string) {
  return db.select().from(botIntegrations).where(and(eq(botIntegrations.userId, userId), eq(botIntegrations.botId, botId)));
}

export async function getBotForHookManager(db: Db, userId: string, botId: string) {
  const [bot] = await db.select({ userId: bots.userId }).from(bots).where(and(eq(bots.id, botId), sql`${bots.archivedAt} is null`, botHookActorCondition(userId)));
  return bot;
}

export async function attachBotIntegration(db: Db, input: { userId: string; botId: string; provider: HookProvider | "slack" | "teams"; secretId: string }): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.select().from(users).where(eq(users.id, input.userId)).for("update");
    if (!await lockActorAccess(tx, input.userId)) return false;
    const [bot] = await tx.select().from(bots).where(and(eq(bots.userId, input.userId), eq(bots.id, input.botId), sql`${bots.archivedAt} is null`)).for("share");
    if (!bot) return false;
    const [old] = await tx.select().from(botIntegrations).where(and(eq(botIntegrations.userId, input.userId), eq(botIntegrations.botId, input.botId), eq(botIntegrations.provider, input.provider))).for("update");
    if (old?.secretId) return false;
    if (old) await tx.update(botIntegrations).set({ enabled: true, secretId: input.secretId, revision: old.revision + 1 }).where(and(eq(botIntegrations.userId, input.userId), eq(botIntegrations.id, old.id)));
    else await tx.insert(botIntegrations).values(input);
    return true;
  });
}

export async function revokeBotIntegration(db: Db, input: { userId: string; botId: string; provider: HookProvider | "slack" | "teams" }) {
  return db.transaction(async (tx) => {
    const scope = and(eq(botIntegrations.userId, input.userId), eq(botIntegrations.botId, input.botId), eq(botIntegrations.provider, input.provider));
    const [row] = await tx.select().from(botIntegrations).where(scope).for("update");
    if (!row) return undefined;
    await tx.update(botIntegrations).set({ enabled: false, secretId: null, revision: row.revision + 1 }).where(scope);
    return row.secretId;
  });
}

export async function checkBotHookClient(db: Db, input: { clientKey: string; timestamp?: number; now?: Date }): Promise<"allowed" | "invalid" | "rate_limit"> {
  const [time] = await db.execute<{ now: Date }>(sql`select ${clockOf(input.now)} as now`);
  const now = new Date(time!.now);
  if (input.timestamp !== undefined && Math.abs(now.getTime() - input.timestamp * 1000) > 300_000) return "invalid";
  const [row] = await db.select().from(routineHookFailures).where(and(eq(routineHookFailures.clientKey, input.clientKey), eq(routineHookFailures.windowStart, minuteOf(now))));
  return (row?.count ?? 0) >= BOT_HOOK_FAILURES_PER_MINUTE ? "rate_limit" : "allowed";
}

export async function recordBotHookFailure(db: Db, input: { clientKey: string; now?: Date }): Promise<void> {
  await db.transaction(async (tx) => {
    const clock = clockOf(input.now);
    const [time] = await tx.execute<{ now: Date }>(sql`select ${clock} as now`);
    await tx.delete(routineHookFailures).where(lt(routineHookFailures.windowStart, sql`${clock} - interval '2 minutes'`));
    await tx.insert(routineHookFailures).values({ clientKey: input.clientKey, windowStart: minuteOf(new Date(time!.now)), count: 1 }).onConflictDoUpdate({ target: [routineHookFailures.clientKey, routineHookFailures.windowStart], set: { count: sql`${routineHookFailures.count} + 1` } });
  });
}

/** One verified delivery, one snapshot, one task/run/job, and up to five history links. */
export async function acceptBotHook(db: Db, input: { userId: string; botId: string; provider: HookProvider; integrationId: string; revision: number; fingerprint: string; timestamp?: number; payload: RoutineHookPayload; bodyBytes: number; now?: Date }): Promise<{ status: "accepted"; runId: string | null } | { status: "invalid" | "replay" | "rate_limit" }> {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, input.userId)) return { status: "invalid" };
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`bot_hook:${input.userId}`}, 0))`);
    const [source] = await tx.select().from(botIntegrations).where(and(eq(botIntegrations.userId, input.userId), eq(botIntegrations.botId, input.botId), eq(botIntegrations.id, input.integrationId), eq(botIntegrations.provider, input.provider))).for("update");
    if (!source?.enabled || !source.secretId || source.revision !== input.revision) return { status: "invalid" };
    const clock = clockOf(input.now);
    const [time] = await tx.execute<{ now: Date }>(sql`select ${clock} as now`);
    const now = new Date(time!.now);
    if (input.timestamp !== undefined && Math.abs(now.getTime() - input.timestamp * 1000) > 300_000) return { status: "invalid" };
    const [bot] = await tx.select().from(bots).where(and(eq(bots.userId, input.userId), eq(bots.id, input.botId))).for("share");
    if (!bot || bot.archivedAt) return { status: "invalid" };
    const matches = await tx.select().from(schedules).where(and(botHookActorCondition(schedules.userId, bot.userId, bot.memberPrivate), eq(schedules.botId, bot.id), eq(schedules.enabled, true), input.provider === "github" ? eq(schedules.githubEnabled, true) : eq(schedules.webhookEnabled, true))).orderBy(desc(schedules.updatedAt), asc(schedules.id)).limit(5).for("update");
    const audit = async (outcome: "accepted" | "replay" | "rate_limit", userId = input.userId, threadId: string | null = null, runId: string | null = null) => {
      await insertAuditEvent(tx, { userId, botId: input.botId, threadId, runId, toolCallId: null, initiatorKind: "routine", eventType: "routine.webhook_received", action: `bot.${input.provider}`, intent: "write", target: { outcome, bodyBytes: String(input.bodyBytes) }, decision: outcome === "accepted" ? "allow" : "deny", decisionSource: "user_request", ruleId: null, ruleLabel: null, carriedOut: outcome === "accepted", decidedEventId: null, errorName: null });
    };
    const [existing] = await tx.select({ id: botHookDeliveries.id }).from(botHookDeliveries).where(and(eq(botHookDeliveries.userId, input.userId), eq(botHookDeliveries.integrationId, source.id), eq(botHookDeliveries.revision, input.revision), eq(botHookDeliveries.fingerprint, input.fingerprint)));
    if (existing) { await audit("replay"); return { status: "replay" }; }
    const byCreator = new Map<string, typeof matches>();
    for (const routine of matches) {
      const group = byCreator.get(routine.userId);
      if (group) group.push(routine);
      else byCreator.set(routine.userId, [routine]);
    }
    for (const [userId, routines] of byCreator) {
      if (userId !== input.userId && !await lockActorAccess(tx, userId)) return { status: "invalid" };
      const [thread] = await tx.select({ id: threads.id }).from(threads).where(and(eq(threads.userId, userId), eq(threads.botId, input.botId), eq(threads.id, routines[0]!.threadId), sql`${threads.archivedAt} is null`)).for("share");
      if (!thread || !await hasActiveBotAccess(tx, { userId, botId: bot.id })) return { status: "invalid" };
    }
    for (const routine of matches) {
      if (await countWaitingRoutine(tx, routine.userId, routine.id) >= BOT_HOOK_MAX_WAITING) { await audit("rate_limit"); return { status: "rate_limit" }; }
    }
    if (!await reserveInboundQuota(tx, { userId: input.userId, botId: input.botId, now })) { await audit("rate_limit"); return { status: "rate_limit" }; }
    const receipt = { integrationId: source.id, revision: input.revision, fingerprint: input.fingerprint, acceptedAt: clock };
    let firstRunId: string | null = null;
    // Keep the deduplication receipt with the integration even when only other creators match.
    if (!byCreator.has(input.userId)) {
      await tx.insert(botHookDeliveries).values({ ...receipt, userId: input.userId, routineIds: [] });
      await audit("accepted");
    }
    for (const [userId, routines] of byCreator) {
      const threadId = routines[0]!.threadId;
      const runId = crypto.randomUUID();
      firstRunId ??= runId;
      const [task] = await tx.insert(routineTasks).values({ userId, botId: input.botId, threadId, prompt: combinedInboundPrompt(routines), modelId: bot.modelId, thinkingLevel: bot.thinkingLevel, untrustedPayload: input.payload }).returning();
      await tx.insert(runs).values({ id: runId, threadId, taskId: task!.id, status: "queued", initiator: "routine" });
      for (const routine of routines) {
        const scheduledFor = sql`date_trunc('milliseconds', greatest(${clock}, coalesce((select max(${scheduleFires.scheduledFor}) + interval '1 millisecond' from ${scheduleFires} where ${scheduleFires.userId} = ${userId} and ${scheduleFires.scheduleId} = ${routine.id}), ${clock}))) + interval '1 microsecond'`;
        await tx.insert(scheduleFires).values({ userId, scheduleId: routine.id, scheduledFor, runId, runThreadId: threadId, status: "pending", kind: "webhook" });
      }
      await queueRoutineExecution(tx, { userId, threadId, runId });
      await tx.insert(botHookDeliveries).values({ ...receipt, userId, routineIds: routines.map((row) => row.id), taskId: task!.id });
      await audit("accepted", userId, threadId, runId);
    }
    return { status: "accepted", runId: firstRunId };
  });
}

