import { and, eq, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, DbTransaction } from "../client.ts";
import { revokedAccess, users } from "../schema.ts";

export const ACTOR_REVOKED_CHANNEL = "ownbot_actor_revoked";
const CHANGE_FEED_REVOCATION_PREFIX = "feed:";
const accessActor = alias(users, "access_actor");

/** Wake listeners after the transaction that revoked access commits. */
export async function notifyActorRevoked(db: Db | DbTransaction, userId: string, scope: "actor" | "feed"): Promise<void> {
  const payload = scope === "feed" ? `${CHANGE_FEED_REVOCATION_PREFIX}${userId}` : userId;
  await db.execute(sql`select pg_notify(${ACTOR_REVOKED_CHANNEL}, ${payload})`);
}

export function readActorRevocation(payload: string) {
  const feedOnly = payload.startsWith(CHANGE_FEED_REVOCATION_PREFIX);
  return { userId: feedOnly ? payload.slice(CHANGE_FEED_REVOCATION_PREFIX.length) : payload, feedOnly };
}

export class ActorAccessRevokedError extends Error {
  constructor() {
    super("Actor access is revoked");
    this.name = "ActorAccessRevokedError";
  }
}

export function actorAccessCondition(userId: string | SQLWrapper) {
  return sql`not exists (
    select 1 from ${revokedAccess} join ${users} as ${sql.identifier("access_actor")}
      on ${revokedAccess.email} = lower(trim(${accessActor.email}))
    where ${accessActor.id} = ${userId}
  )`;
}

export async function getActorAccessEpoch(db: Db | DbTransaction, userId: string): Promise<number | undefined> {
  const [actor] = await db.select({ epoch: users.authEpoch }).from(users)
    .where(and(eq(users.id, userId), actorAccessCondition(userId)));
  return actor?.epoch;
}

export async function hasActorAccess(db: Db | DbTransaction, userId: string): Promise<boolean> {
  return await getActorAccessEpoch(db, userId) !== undefined;
}

// Only the short deny transaction takes the exclusive lock. Cleanup never holds
// it, and an outbound call must release the shared lock before doing network I/O.
function actorLockKey(userId: string) {
  return sql`hashtextextended('ownbot.actor.access:' || cast(${userId} as uuid)::text, 0)`;
}

export async function lockActorAccess(tx: DbTransaction, userId: string): Promise<boolean> {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(${actorLockKey(userId)})`);
  return hasActorAccess(tx, userId);
}

export async function lockActorRevocation(tx: DbTransaction, userId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${actorLockKey(userId)})`);
}
