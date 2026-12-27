import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { ExecutionIntentSchema, PERSONAL_SIGN_IN_PROVIDERS, type ExecutionIntent, type RunLease, type RunScope } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { backgroundJobs, bots, routineTasks, runs, scheduleFires, schedules, threads } from "../schema.ts";
import { insertEvents } from "./events.ts";
import { lockThreadForWrite } from "./threads.ts";
import { stageBackgroundJob } from "./job-outbox.ts";
import { withRunLease } from "./run-leases.ts";
import { wakeBotWaits, wokenWaitsText } from "./bot-waits.ts";
import { recordTaskThreadActivity } from "./task-activity.ts";
import { getPersonalGatewaySelection } from "./gateway-provider-accounts.ts";
import { getProviderAccount } from "./provider-accounts.ts";
import { publishThreadChanges } from "./thread-changes.ts";

/** Called inside admission's transaction so the durable input and dispatch lane commit together. */
export async function storeExecutionIntent(tx: DbTransaction, scope: RunScope, value: ExecutionIntent, directDispatch = false): Promise<void> {
  const intent = ExecutionIntentSchema.parse(value);
  await lockThreadForWrite(tx, scope);
  const provider = intent.bot.provider;
  if (!intent.bot.personalProvider && intent.bot.runtimeKind === "cli" && provider && PERSONAL_SIGN_IN_PROVIDERS.includes(provider)) {
    const [owned] = await tx.select({ id: bots.id }).from(bots)
      .innerJoin(threads, and(eq(threads.botId, bots.id), eq(threads.userId, scope.userId)))
      .where(and(eq(threads.id, scope.threadId), eq(bots.id, intent.bot.id), eq(bots.userId, scope.userId), eq(bots.memberPrivate, true)));
    // Pin only a ready account. Without one the run resolves its access when it starts, so an
    // owner grant through the model gateway can serve it.
    const account = owned ? await getProviderAccount(tx, { userId: scope.userId, provider }) : undefined;
    if (account?.state === "ready") intent.bot.personalProvider = { mode: "own_sign_in", revision: account.revision };
  }
  const [row] = await tx.update(runs).set({ executionIntent: intent, directDispatch }).where(and(
    eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId), eq(runs.status, "queued"),
  )).returning({ id: runs.id });
  if (!row) throw new Error("Execution intent requires a queued owned run");
  if (!directDispatch) await stageBackgroundJob(tx, { job: { name: "run.continue", payload: scope }, availableAt: new Date() });
  await publishThreadChanges(tx, [scope.threadId]);
  await recordTaskThreadActivity(tx, scope);
}

export async function loadExecutionIntent(db: Db, scope: RunScope): Promise<ExecutionIntent | undefined> {
  const [row] = await db.select({ intent: runs.executionIntent }).from(runs).innerJoin(threads, eq(threads.id, runs.threadId))
    .where(and(eq(threads.userId, scope.userId), eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
  return row?.intent ? ExecutionIntentSchema.parse(row.intent) : undefined;
}

/** Pin a personal gateway account for intents admitted outside the interactive path, or queued before connection. */
export async function pinPersonalGatewayIntent(db: Db, scope: RunLease, intent: ExecutionIntent, deployment: string) {
  const provider = intent.bot.provider;
  if (intent.bot.personalProvider?.mode === "personal_gateway" || intent.bot.runtimeKind !== "cli" || !provider) return;
  const selected = await getPersonalGatewaySelection(db, { userId: scope.userId, provider }, deployment);
  if (!selected) return;
  const { revision } = selected;
  const personalProvider = { mode: "personal_gateway", deployment, revision } as const;
  await withRunLease(db, scope, scope, async (tx) => {
    await tx.update(runs).set({
      executionIntent: sql`jsonb_set(${runs.executionIntent}, '{bot,personalProvider}', ${JSON.stringify(personalProvider)}::jsonb)`,
    }).where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
  }, { allowStop: true });
  intent.bot.personalProvider = personalProvider;
}

/** Routines keep their user turn off the active thread until the business lease is acquired. */
export async function queueRoutineExecution(tx: DbTransaction, scope: RunScope): Promise<void> {
  await lockThreadForWrite(tx, scope);
  const [row] = await tx.select({ task: routineTasks, bot: bots }).from(runs)
    .innerJoin(routineTasks, and(eq(routineTasks.id, runs.taskId), eq(routineTasks.threadId, runs.threadId)))
    .innerJoin(bots, eq(bots.id, routineTasks.botId))
    .where(and(eq(routineTasks.userId, scope.userId), eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId), eq(runs.status, "queued")));
  if (!row) throw new Error("Queued routine task is missing");
  const fires = await tx.select({ routineId: scheduleFires.scheduleId }).from(scheduleFires)
    .where(and(eq(scheduleFires.userId, scope.userId), eq(scheduleFires.runThreadId, scope.threadId), eq(scheduleFires.runId, scope.runId))).orderBy(scheduleFires.scheduleId);
  // The run wakes the bot's open waits for its routines and repeats their requests.
  const routineIds = [...new Set([...fires.map((fire) => fire.routineId), ...(row.task.scheduleId ? [row.task.scheduleId] : [])])];
  const woken = await wakeBotWaits(tx, { userId: scope.userId, botId: row.bot.id, threadId: scope.threadId, runId: scope.runId, routineIds });
  const prompt = woken.length > 0 ? `${row.task.prompt}\n\n${wokenWaitsText(woken)}` : row.task.prompt;
  await storeExecutionIntent(tx, scope, ExecutionIntentSchema.parse({
    version: 1, bot: {
      id: row.bot.id, instructions: row.bot.instructions, modelId: row.task.modelId ?? row.bot.modelId,
      runtimeKind: row.bot.runtimeKind, provider: row.bot.provider, runtimeEndpointUrl: row.bot.runtimeEndpointUrl,
      memberEdited: row.bot.memberEdited,
      thinkingLevel: row.bot.thinkingLevel, reasoningDisplay: row.bot.reasoningDisplay,
    },
    initiator: "routine", thinkingLevel: row.task.thinkingLevel ?? undefined,
    untrustedPayload: row.task.untrustedPayload ?? undefined, continuesRoutine: true,
    userMessages: [{ id: crypto.randomUUID(), text: prompt }], resume: null, resumed: [], remote: [], admitted: false,
  }));
  await insertEvents(tx, { threadId: scope.threadId, events: fires.map(({ routineId }) => ({
    type: "CUSTOM", payload: { type: "CUSTOM", name: "routine.fired", value: { routineId, runId: scope.runId } },
  })) });
  await tx.update(backgroundJobs).set({ finishedAt: new Date(), leaseUntil: null, leaseToken: null })
    .where(and(eq(backgroundJobs.userId, scope.userId), eq(backgroundJobs.threadId, scope.threadId), eq(backgroundJobs.runId, scope.runId)));
}

/** Bounded cutover drain for pre-worker queued tasks; never changes a live execution. */
export async function promoteQueuedRoutineExecutions(db: Db): Promise<void> {
  const queued = await db.select({ userId: threads.userId, threadId: runs.threadId, runId: runs.id }).from(runs)
    .innerJoin(threads, eq(threads.id, runs.threadId))
    .where(and(eq(runs.status, "queued"), eq(runs.initiator, "routine"), isNull(runs.executionIntent)))
    .orderBy(asc(runs.createdAt), asc(runs.threadId), asc(runs.id)).limit(100);
  for (const scope of queued) await db.transaction(async (tx) => {
    await lockThreadForWrite(tx, scope);
    const [current] = await tx.select({ id: runs.id }).from(runs).where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId), eq(runs.status, "queued"), isNull(runs.executionIntent))).for("update");
    if (current) await queueRoutineExecution(tx, scope);
  });
}

/** The occurrence ledger is diagnostic; the run lease is the sole execution authority. */
export async function getRunRoutineLinks(db: Db | DbTransaction, scope: RunScope) {
  const [row] = await db.select({ scheduleId: routineTasks.scheduleId }).from(runs)
    .innerJoin(routineTasks, and(eq(routineTasks.id, runs.taskId), eq(routineTasks.threadId, runs.threadId)))
    .where(and(eq(routineTasks.userId, scope.userId), eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
  const links = await db.select({ id: scheduleFires.scheduleId }).from(scheduleFires).where(and(eq(scheduleFires.userId, scope.userId), eq(scheduleFires.runId, scope.runId), eq(scheduleFires.runThreadId, scope.threadId)));
  return { primary: row?.scheduleId ?? null, ids: [...new Set([...links.map((link) => link.id), ...(row?.scheduleId ? [row.scheduleId] : [])])].sort() };
}

export async function markRoutineExecutionStarted(db: Db, scope: RunLease): Promise<void> {
  const { ids, primary } = await getRunRoutineLinks(db, scope);
  if (!ids.length) return;
  await db.transaction(async (tx) => {
    // Occurrence producers lock schedule before thread; keep that order during the cutover.
    await tx.select({ id: schedules.id }).from(schedules).where(and(eq(schedules.userId, scope.userId), inArray(schedules.id, ids))).orderBy(schedules.id).for("update");
    await withRunLease(tx, scope, scope, async (write) => {
      await write.update(scheduleFires).set({ status: "started", reason: null, leaseUntil: null, leaseToken: null })
        .where(and(eq(scheduleFires.userId, scope.userId), inArray(scheduleFires.scheduleId, ids), eq(scheduleFires.runId, scope.runId), or(eq(scheduleFires.runThreadId, scope.threadId), and(isNull(scheduleFires.runThreadId), primary ? eq(scheduleFires.scheduleId, primary) : sql`false`)), eq(scheduleFires.status, "pending")));
      await write.update(schedules).set({ enabled: false })
        .where(and(eq(schedules.userId, scope.userId), inArray(schedules.id, ids), isNull(schedules.nextRunAt), eq(schedules.webhookEnabled, false), eq(schedules.githubEnabled, false), isNull(schedules.messageProvider)));
    }, { allowStop: true });
  });
}
