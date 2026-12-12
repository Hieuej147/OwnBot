import { and, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { backgroundJobKey, TEACH_DURATION_MS, type BackgroundJob, type JobReceipt } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { teachSessions } from "../schema.ts";
import { cancelBackgroundJob, deferBackgroundJob, lockCurrentBackgroundJob, retireBackgroundJob, stageBackgroundJob } from "./job-outbox.ts";

type BotScope = { userId: string; botId: string };
type SessionScope = BotScope & { id: string };
export type TeachSessionRow = typeof teachSessions.$inferSelect;
type Lease = { leaseId: string; generation: number; instance: string };
type Patch = Partial<Pick<TeachSessionRow, "status" | "goal" | "recording" | "draft" | "truncated" |
  "leaseId" | "generation" | "instance" | "skillId" | "skillName">>;

const unfinished = inArray(teachSessions.status, ["recording", "drafting"]);
const active = inArray(teachSessions.status, ["recording", "drafting", "draft", "saved"]);
const clock = sql`clock_timestamp()`;
const live = and(active, gt(teachSessions.expiresAt, clock));
const forUser = (userId: string) => eq(teachSessions.userId, userId);
const forBot = (scope: BotScope) => and(forUser(scope.userId), eq(teachSessions.botId, scope.botId));
const forSession = (scope: SessionScope) => and(forBot(scope), eq(teachSessions.id, scope.id));
const deadline = (ms: number) => sql`date_trunc('milliseconds', ${clock}) + ${ms} * interval '1 millisecond'`;
const expiryJob = ({ userId, botId, id }: SessionScope): BackgroundJob => ({ name: "teach.expire", payload: { userId, botId, id } });
const cleared = { goal: "", draft: null, recording: null, leaseId: null, generation: null, instance: null, skillId: null, skillName: null, truncated: false };
const expired = { ...cleared, status: "expired" as const, updatedAt: clock };

export function createTeachSessionRepo(db: Db) {
  return {
    async get(scope: BotScope, id?: string) {
      const [row] = await db.select().from(teachSessions)
        .where(and(forBot(scope), live, id === undefined ? undefined : eq(teachSessions.id, id))).limit(1);
      return row;
    },
    start(scope: SessionScope, goal: string, lease: Lease, startCapture: () => Promise<void>) {
      return db.transaction(async (tx) => {
        // A per-user lock serializes the quota across bots and across API processes.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('ownbot.teach:' || ${scope.userId}::uuid::text, 0))`);
        const rows = await tx.select({ botId: teachSessions.botId }).from(teachSessions)
          .where(and(forUser(scope.userId), live)).limit(4);
        if (rows.length === 4 || rows.some(({ botId }) => botId === scope.botId)) return undefined;
        await startCapture();
        const [row] = await tx.insert(teachSessions).values({ ...scope, goal, ...lease, expiresAt: deadline(TEACH_DURATION_MS) }).returning();
        await stageBackgroundJob(tx, { job: expiryJob(scope), availableAt: row!.expiresAt });
        return row!;
      });
    },
    withSession<T>(scope: SessionScope, run: (row: TeachSessionRow | undefined, tx: DbTransaction) => Promise<T>): Promise<T> {
      return db.transaction(async (tx) => {
        const [row] = await tx.select().from(teachSessions).where(and(forSession(scope), live)).for("update");
        return run(row, tx);
      });
    },
    async update(tx: DbTransaction, scope: SessionScope, changes: Patch, ttlMs?: number) {
      const [row] = await tx.update(teachSessions).set({
        ...(changes.status === "discarded" ? cleared : {}), ...changes,
        updatedAt: clock, ...(ttlMs === undefined ? {} : { expiresAt: deadline(ttlMs) }),
      }).where(forSession(scope)).returning();
      if (!row) throw new Error("Locked teaching session is missing");
      if (row.status === "discarded") await cancelBackgroundJob(tx, expiryJob(scope));
      else if (ttlMs !== undefined) await stageBackgroundJob(tx, { job: expiryJob(scope), availableAt: row.expiresAt });
      return row;
    },
  };
}

export type TeachSessionRepo = ReturnType<typeof createTeachSessionRepo>;

export async function expireTeachSession(db: Db, scope: SessionScope, receipt: JobReceipt): Promise<void> {
  if (receipt.userId !== scope.userId || receipt.key !== backgroundJobKey(expiryJob(scope))) return;
  await db.transaction(async (tx) => {
    const [row] = await tx.select({
      expiresAt: teachSessions.expiresAt, due: sql<boolean>`${teachSessions.expiresAt} <= ${clock}`,
    }).from(teachSessions).where(and(forSession(scope), active)).for("update");
    // Match the session-then-outbox lock order used when a draft renews its deadline.
    if (!await lockCurrentBackgroundJob(tx, receipt)) return;
    if (row && !row.due) {
      await deferBackgroundJob(tx, receipt, row.expiresAt);
      return;
    }
    if (row) await tx.update(teachSessions).set(expired).where(and(forSession(scope), lte(teachSessions.expiresAt, clock)));
    await retireBackgroundJob(tx, receipt);
  });
}

/** Startup recovery has no caller. It only invalidates unfinished captures in their stored scopes. */
export async function expireInterruptedTeachSessions(db: Db) {
  const interrupted = db.select({
    id: teachSessions.id, userId: teachSessions.userId, botId: teachSessions.botId,
    leaseId: teachSessions.leaseId, generation: teachSessions.generation, instance: teachSessions.instance,
  }).from(teachSessions).where(unfinished).as("interrupted");
  return db.update(teachSessions).set(expired).from(interrupted).where(and(
    eq(teachSessions.userId, interrupted.userId),
    eq(teachSessions.botId, interrupted.botId),
    eq(teachSessions.id, interrupted.id),
    // Recheck after waiting for a concurrent draft completion.
    unfinished,
  )).returning({
    id: interrupted.id, userId: interrupted.userId, botId: interrupted.botId,
    leaseId: interrupted.leaseId, generation: interrupted.generation, instance: interrupted.instance,
  });
}
