import { and, eq, gt, lte, or, sql } from "drizzle-orm";
import type { Db, DbTransaction } from "../client.ts";
import { memberRequestLimits, memberStreamLeases } from "../schema.ts";

function lockBudget(tx: DbTransaction, kind: string, userId: string, name: string) {
  return tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["ownbot.member_limits", kind, userId, name])}, 0))`);
}

export async function consumeMemberRequest(db: Db, userId: string, policy: string, max: number, windowMs: number) {
  return db.transaction(async (tx) => {
    await lockBudget(tx, "requests", userId, policy);
    const expired = lte(memberRequestLimits.expiresAt, sql`statement_timestamp()`);
    const expiresAt = sql`statement_timestamp() + ${windowMs} * interval '1 millisecond'`;
    const [row] = await tx.insert(memberRequestLimits).values({ userId, policy, count: 1, expiresAt })
      .onConflictDoUpdate({
        target: [memberRequestLimits.userId, memberRequestLimits.policy],
        set: {
          count: sql`case when ${expired} then 1 else ${memberRequestLimits.count} + 1 end`,
          expiresAt: sql`case when ${expired} then ${expiresAt} else ${memberRequestLimits.expiresAt} end`,
        },
        setWhere: or(expired, sql`${memberRequestLimits.count} < ${max}`),
      }).returning({ count: memberRequestLimits.count });
    return Boolean(row);
  });
}

const streamExpiry = (ttlMs: number) => sql`statement_timestamp() + ${ttlMs} * interval '1 millisecond'`;

export async function reserveMemberStream(db: Db, userId: string, pool: string, id: string, max: number, ttlMs: number) {
  return db.transaction(async (tx) => {
    await lockBudget(tx, "streams", userId, pool);
    const scope = and(eq(memberStreamLeases.userId, userId), eq(memberStreamLeases.pool, pool));
    await tx.delete(memberStreamLeases).where(and(scope, lte(memberStreamLeases.expiresAt, sql`clock_timestamp()`)));
    if (await tx.$count(memberStreamLeases, scope) >= max) return false;
    await tx.insert(memberStreamLeases).values({ id, userId, pool, expiresAt: streamExpiry(ttlMs) });
    return true;
  });
}

export async function renewMemberStream(db: Db, id: string, ttlMs: number) {
  const [lease] = await db.update(memberStreamLeases).set({ expiresAt: streamExpiry(ttlMs) })
    .where(and(eq(memberStreamLeases.id, id), gt(memberStreamLeases.expiresAt, sql`clock_timestamp()`)))
    .returning({ id: memberStreamLeases.id });
  return Boolean(lease);
}

export async function releaseMemberStream(db: Db, id: string) {
  await db.delete(memberStreamLeases).where(eq(memberStreamLeases.id, id));
}
