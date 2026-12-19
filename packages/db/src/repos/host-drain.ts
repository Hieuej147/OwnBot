import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db, DbTransaction } from "../client.ts";
import { hostDrain, runs } from "../schema.ts";

type HostDrain = typeof hostDrain.$inferSelect;
const singleton = eq(hostDrain.id, 1);
const databaseTime = sql`statement_timestamp()`;

export async function readHostDrain(db: Db | DbTransaction, now?: Date) {
  const [drain] = await db.select().from(hostDrain).where(and(singleton, gt(hostDrain.expiresAt, now ?? databaseTime)));
  return drain;
}

/** Serialize the drain boundary with the transaction that puts a queued run into execution. */
export async function lockRunClaims(tx: DbTransaction) {
  await tx.execute(sql`select pg_advisory_xact_lock(14598108)`);
}

export function beginHostDrain(db: Db, input: Pick<HostDrain, "owner" | "reason"> & { ttlMs: number }, now?: Date) {
  return db.transaction(async (tx) => {
    await lockRunClaims(tx);
    const { owner, reason, ttlMs } = input;
    const time = now ?? databaseTime;
    const timestamp = now ? sql`${now.toISOString()}::timestamptz` : databaseTime;
    const expiresAt = sql`${timestamp} + ${ttlMs} * interval '1 millisecond'`;
    const expired = sql`${hostDrain.expiresAt} <= ${timestamp}`;
    const [drain] = await tx.insert(hostDrain).values({ id: 1, owner, reason, startedAt: time, expiresAt })
      .onConflictDoUpdate({
        target: hostDrain.id,
        set: { owner, reason, startedAt: sql`case when ${expired} then ${timestamp} else ${hostDrain.startedAt} end`, expiresAt },
        setWhere: or(expired, and(eq(hostDrain.owner, owner), eq(hostDrain.reason, reason))),
      }).returning();
    return drain;
  });
}

/** Keep an existing drain alive without recreating it after an operator ends it. */
export async function renewHostDrain(db: Db, owner: string, ttlMs: number, now?: Date) {
  const time = now ? sql`${now.toISOString()}::timestamptz` : databaseTime;
  const [drain] = await db.update(hostDrain).set({ expiresAt: sql`${time} + ${ttlMs} * interval '1 millisecond'` })
    .where(and(singleton, eq(hostDrain.owner, owner), gt(hostDrain.expiresAt, time))).returning();
  return drain;
}

export async function endHostDrain(db: Db, owner?: string) {
  await db.delete(hostDrain).where(owner ? and(singleton, eq(hostDrain.owner, owner)) : singleton);
}

export async function countRunningHostRuns(db: Db, now?: Date) {
  const [count] = await db.select({ total: sql<number>`count(*)::int` }).from(runs).where(and(
    inArray(runs.status, ["leased", "running"]),
    or(isNull(runs.leaseUntil), gt(runs.leaseUntil, now ?? databaseTime)),
  ));
  return count!.total;
}
