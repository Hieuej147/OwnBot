import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { PersonalProviderHome, ProviderId } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { runProviderTransaction } from "../provider-transactions.ts";
import { providerAccounts, providerLoginFlows } from "../schema.ts";

export type ProviderAccount = typeof providerAccounts.$inferSelect;
export type ProviderLoginFlowRecord = typeof providerLoginFlows.$inferSelect;
export type ProviderAccountScope = { userId: string; provider: ProviderId };
const match = (scope: ProviderAccountScope) => and(eq(providerAccounts.userId, scope.userId), eq(providerAccounts.provider, scope.provider));
const flowMatch = (scope: ProviderAccountScope) => and(eq(providerLoginFlows.userId, scope.userId), eq(providerLoginFlows.provider, scope.provider));
const accountKey = (scope: ProviderAccountScope) => `ownbot.provider-account:${scope.userId}:${scope.provider}`;
const accountLock = (scope: ProviderAccountScope) => sql`hashtextextended(${accountKey(scope)}, 0)`;

export function withProviderAccountTransaction<T>(db: Db, scope: ProviderAccountScope, work: (tx: DbTransaction) => Promise<T>) {
  return runProviderTransaction(db, accountKey(scope), work);
}

export function personalProviderHome(account: ProviderAccount): PersonalProviderHome {
  return { userId: account.userId, homeRef: account.homeRef, generation: account.homeGeneration };
}

export function listProviderAccounts(db: Db, userId: string) {
  return db.select().from(providerAccounts).where(eq(providerAccounts.userId, userId));
}

export async function getProviderAccount(db: Db | DbTransaction, scope: ProviderAccountScope) {
  const [account] = await db.select().from(providerAccounts).where(match(scope));
  return account;
}

async function readAccountForUpdate(tx: DbTransaction, scope: ProviderAccountScope, create: boolean) {
  if (create) await tx.insert(providerAccounts).values({
    ...scope, homeRef: crypto.randomUUID(), homeGeneration: 1, revision: 1, state: "signed_out",
  }).onConflictDoNothing();
  const [account] = await tx.select().from(providerAccounts).where(match(scope)).for("update");
  return account;
}

export async function lockProviderAccount(tx: DbTransaction, scope: ProviderAccountScope, create = false) {
  await tx.execute(sql`select pg_advisory_xact_lock(${accountLock(scope)})`);
  return readAccountForUpdate(tx, scope, create);
}

export async function updateProviderAccount(tx: DbTransaction, account: ProviderAccount, values: Partial<Pick<ProviderAccount,
  "homeRef" | "homeGeneration" | "state" | "writer" | "writerExpiresAt">>) {
  const [updated] = await tx.update(providerAccounts).set({ ...values, revision: account.revision + 1 })
    .where(and(match(account), eq(providerAccounts.revision, account.revision))).returning();
  if (!updated) throw new Error("Provider account revision changed");
  return updated;
}

export async function getProviderLoginFlow(db: Db | DbTransaction, scope: ProviderAccountScope) {
  const [flow] = await db.select().from(providerLoginFlows).where(flowMatch(scope));
  return flow;
}

export async function insertProviderLoginFlow(tx: DbTransaction, flow: typeof providerLoginFlows.$inferInsert) {
  const [inserted] = await tx.insert(providerLoginFlows).values(flow).returning();
  return inserted!;
}

export async function deleteProviderLoginFlow(tx: DbTransaction, scope: ProviderAccountScope) {
  await tx.delete(providerLoginFlows).where(flowMatch(scope));
}

export async function consumeProviderLoginNonce(tx: DbTransaction, flow: ProviderLoginFlowRecord, now: Date) {
  const [used] = await tx.update(providerLoginFlows).set({ answeredAt: now }).where(and(
    flowMatch(flow), eq(providerLoginFlows.id, flow.id), isNull(providerLoginFlows.answeredAt),
  )).returning();
  return used;
}

/** Called inside the same transaction as any other resource required by the writer. */
export async function reserveProviderAccountWriter(tx: DbTransaction, scope: ProviderAccountScope, revision: number | undefined, until: Date, now: Date, mode: "wait" | "try" = "wait") {
  if (mode === "try") {
    // Sign-in can hold the account across a supervisor call. Never wait for it while holding a computer row.
    const [lock] = await tx.execute<{ acquired: boolean }>(sql`select pg_try_advisory_xact_lock(${accountLock(scope)}) as acquired`);
    if (!lock?.acquired) return "busy" as const;
  } else {
    await tx.execute(sql`select pg_advisory_xact_lock(${accountLock(scope)})`);
  }
  const current = await readAccountForUpdate(tx, scope, revision === undefined);
  if (!current || (revision !== undefined && (current.state !== "ready" || current.revision !== revision))) return "unavailable" as const;
  if (current.writerExpiresAt && current.writerExpiresAt > now) return "busy" as const;
  const writer = crypto.randomUUID();
  const [account] = await tx.update(providerAccounts).set({
    writer, writerExpiresAt: until, ...(revision === undefined ? { state: "signed_out" as const } : {}),
  }).where(match(scope)).returning();
  return { account: account!, writer };
}

export async function claimProviderAccountWriter(db: Db, scope: ProviderAccountScope, revision: number, until: Date, now = new Date()) {
  const claim = await withProviderAccountTransaction(db, scope, (tx) => reserveProviderAccountWriter(tx, scope, revision, until, now));
  return typeof claim === "string" ? undefined : claim;
}

export async function renewProviderAccountWriter(db: Db, scope: ProviderAccountScope, writer: string, until: Date, now: Date) {
  const [renewed] = await db.update(providerAccounts).set({
    writerExpiresAt: sql`greatest(${providerAccounts.writerExpiresAt}, ${until.toISOString()}::timestamptz)`,
  }).where(and(match(scope), eq(providerAccounts.writer, writer), gt(providerAccounts.writerExpiresAt, now)))
    .returning({ writer: providerAccounts.writer });
  return Boolean(renewed);
}

export async function releaseProviderAccountWriter(db: Db, scope: ProviderAccountScope, writer: string) {
  await db.update(providerAccounts).set({ writer: null, writerExpiresAt: null })
    .where(and(match(scope), eq(providerAccounts.writer, writer)));
}

/** A host account's readiness is still checked by the supervisor. Its row coordinates writers. */
export async function claimHostProviderAccountWriter(db: Db, scope: ProviderAccountScope, until: Date, now = new Date()) {
  const claim = await withProviderAccountTransaction(db, scope, (tx) => reserveProviderAccountWriter(tx, scope, undefined, until, now));
  return typeof claim === "string" ? undefined : { writer: claim.writer };
}
