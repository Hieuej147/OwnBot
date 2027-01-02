import { PersonalGatewayProviderSchema } from "@ownbot/contracts";
import { and, eq, getTableColumns, gt, isNotNull, isNull, ne, notExists, or, sql } from "drizzle-orm";
import type { Db, DbTransaction } from "../client.ts";
import { runProviderTransaction } from "../provider-transactions.ts";
import { gatewayAccountBlobCleanup as cleanup, gatewayProviderAccounts as accounts, users } from "../schema.ts";
import { lockActorAccess } from "./actor-access.ts";
import { removeActorGatewaySignInFlows, type GatewayAccountScope } from "./gateway-sign-in-flows.ts";

export type { GatewayAccountScope };
export type GatewayAccountBlob = GatewayAccountScope & { blobId: string };
export type GatewayAccountAttempt = { id: string; generation: number; kind: "replace" | "refresh" };

const scoped = (scope: GatewayAccountScope) => and(
  eq(accounts.deployment, scope.deployment), eq(accounts.userId, scope.userId), eq(accounts.provider, scope.provider),
);
const pendingBlob = (blob: GatewayAccountBlob) => and(eq(cleanup.blobId, blob.blobId),
  eq(cleanup.deployment, blob.deployment), eq(cleanup.userId, blob.userId), eq(cleanup.provider, blob.provider), isNull(cleanup.liveBlobId));
const attemptFence = (scope: GatewayAccountScope, attempt: GatewayAccountAttempt) => and(
  scoped(scope), eq(accounts.generation, attempt.generation), eq(accounts.attemptId, attempt.id), eq(accounts.attemptKind, attempt.kind),
);
const clearAttempt = { attemptId: null, attemptKind: null, attemptExpiresAt: null } as const;
const updatedAt = sql`clock_timestamp()`;

export function withGatewayAccountLease<T>(
  db: Db, scope: GatewayAccountScope, work: (tx: DbTransaction, allowed: boolean) => Promise<T>,
): Promise<T> {
  const key = JSON.stringify(["ownbot.gateway-account", scope.deployment, scope.userId.toLowerCase(), scope.provider]);
  return runProviderTransaction(db, key, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(
      jsonb_build_array('ownbot.gateway-account', ${scope.deployment}::text, ${scope.userId}::uuid, ${scope.provider}::text)::text, 0))`);
    const allowed = await lockActorAccess(tx, scope.userId);
    // Keep the user and its cascading account rows stable while accessing the blob.
    const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, scope.userId)).for("key share");
    return work(tx, allowed && !!user);
  });
}

export async function getGatewayProviderAccount(db: Db | DbTransaction, scope: GatewayAccountScope) {
  const [account] = await db.select({
    ...getTableColumns(accounts),
    attemptExpired: sql<boolean>`coalesce(${accounts.attemptExpiresAt} <= clock_timestamp(), false)`,
  }).from(accounts).where(scoped(scope));
  return account;
}

/** A failed refresh retains the connection until the actor disconnects or reconnects. */
export async function getPersonalGatewaySelection(
  db: Db | DbTransaction, { userId, provider }: { userId: string; provider: string }, deployment: string,
) {
  const parsed = PersonalGatewayProviderSchema.safeParse(provider);
  if (!parsed.success) return;
  const account = await getGatewayProviderAccount(db, { deployment, userId, provider: parsed.data });
  if (account?.blobId) return { revision: account.revision, ready: account.status === "ready" };
}

export async function getReadyPersonalGatewayRevision(
  db: Db | DbTransaction, scope: { userId: string; provider: string }, deployment: string,
) {
  const selected = await getPersonalGatewaySelection(db, scope, deployment);
  if (selected?.ready) return selected.revision;
}

/** Commit this reservation before using a refresh token or writing any bytes. */
export async function stageGatewayAccountBlob(tx: DbTransaction, scope: GatewayAccountScope, attempt: GatewayAccountAttempt) {
  if (attempt.kind === "replace" && attempt.generation === 0) {
    await tx.insert(accounts).values({ ...scope, status: "connecting" }).onConflictDoNothing();
  }
  const [claimed] = await tx.update(accounts).set({
    attemptId: attempt.id, attemptKind: attempt.kind, attemptExpiresAt: sql`clock_timestamp() + interval '1 minute'`, updatedAt,
  }).where(and(scoped(scope), eq(accounts.generation, attempt.generation), isNull(accounts.attemptId),
    attempt.kind === "refresh" ? eq(accounts.status, "ready") : undefined)).returning();
  if (!claimed) return false;
  await tx.insert(cleanup).values({ ...scope, blobId: attempt.id });
  return true;
}

export async function publishGatewayAccountBlob(tx: DbTransaction, scope: GatewayAccountScope, attempt: GatewayAccountAttempt) {
  const [account] = await tx.update(accounts).set({
    ...clearAttempt, blobId: attempt.id, status: "ready", generation: sql`${accounts.generation} + 1`,
    revision: attempt.kind === "replace" ? sql`${accounts.revision} + 1` : accounts.revision, updatedAt,
  }).where(attemptFence(scope, attempt)).returning({ generation: accounts.generation, revision: accounts.revision });
  if (!account) return;
  const [tracked] = await tx.update(cleanup).set({ liveBlobId: attempt.id })
    .where(pendingBlob({ ...scope, blobId: attempt.id })).returning({ blobId: cleanup.blobId });
  if (!tracked) throw new Error("gateway_account_blob_untracked");
  return account;
}

export async function abandonGatewayAccountAttempt(tx: DbTransaction, scope: GatewayAccountScope, attempt: GatewayAccountAttempt) {
  await tx.update(accounts).set({
    ...clearAttempt, updatedAt,
    status: sql`case when ${attempt.kind}::text = 'refresh' or ${accounts.blobId} is null then 'needs_reconnect' else ${accounts.status} end`,
  }).where(attemptFence(scope, attempt));
}

const connected = or(isNotNull(accounts.blobId), isNotNull(accounts.attemptId), ne(accounts.status, "needs_reconnect"));
const disconnectValues = {
  ...clearAttempt, blobId: null, status: "needs_reconnect",
  generation: sql`${accounts.generation} + 1`, revision: sql`${accounts.revision} + 1`, updatedAt,
} as const;

export async function disconnectGatewayAccount(tx: DbTransaction, scope: GatewayAccountScope) {
  const [row] = await tx.update(accounts).set(disconnectValues)
    .where(and(scoped(scope), connected))
    .returning({ generation: accounts.generation, revision: accounts.revision });
  return row;
}

/** The caller holds the exclusive actor-access lock in the member revocation transaction. */
export async function disconnectGatewayAccountsForRevocation(tx: DbTransaction, userId: string) {
  await removeActorGatewaySignInFlows(tx, userId);
  await tx.update(accounts).set(disconnectValues).where(and(eq(accounts.userId, userId), connected));
}

export async function listGatewayAccountBlobCleanup(db: Db, deployment: string, after: string | undefined, limit: number): Promise<GatewayAccountBlob[]> {
  return db.select({ blobId: cleanup.blobId, deployment: cleanup.deployment, userId: cleanup.userId, provider: cleanup.provider })
    .from(cleanup).where(and(eq(cleanup.deployment, deployment), isNull(cleanup.liveBlobId),
      after ? gt(cleanup.blobId, after) : undefined,
      notExists(db.select({ id: accounts.attemptId }).from(accounts).where(and(
        eq(accounts.attemptId, cleanup.blobId), sql`${accounts.attemptExpiresAt} > clock_timestamp()`,
      ))),
    )).orderBy(cleanup.blobId).limit(limit);
}

export async function isGatewayAccountBlobPending(tx: DbTransaction, blob: GatewayAccountBlob) {
  const [row] = await tx.select({ id: cleanup.blobId }).from(cleanup).where(pendingBlob(blob));
  return !!row;
}

export async function finishGatewayAccountBlobCleanup(tx: DbTransaction, blob: GatewayAccountBlob) {
  await tx.delete(cleanup).where(pendingBlob(blob));
}
