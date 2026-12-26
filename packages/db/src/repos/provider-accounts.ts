import { and, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import type { PersonalProviderHome, ProviderId } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { providerAccounts, providerLoginFlows } from "../schema.ts";

export type ProviderAccount = typeof providerAccounts.$inferSelect;
export type ProviderLoginFlowRecord = typeof providerLoginFlows.$inferSelect;
export type ProviderAccountScope = { userId: string; provider: ProviderId };
const match = (scope: ProviderAccountScope) => and(eq(providerAccounts.userId, scope.userId), eq(providerAccounts.provider, scope.provider));
const flowMatch = (scope: ProviderAccountScope) => and(eq(providerLoginFlows.userId, scope.userId), eq(providerLoginFlows.provider, scope.provider));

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

export async function lockProviderAccount(tx: DbTransaction, scope: ProviderAccountScope, create = false) {
  if (create) await tx.insert(providerAccounts).values({
    ...scope, homeRef: crypto.randomUUID(), homeGeneration: 1, revision: 1, state: "signed_out",
  }).onConflictDoNothing();
  const [account] = await tx.select().from(providerAccounts).where(match(scope)).for("update");
  return account;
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

export async function claimProviderAccountWriter(db: Db, scope: ProviderAccountScope, revision: number, until: Date, now = new Date()) {
  const writer = crypto.randomUUID();
  const [account] = await db.update(providerAccounts).set({ writer, writerExpiresAt: until }).where(and(
    match(scope), eq(providerAccounts.state, "ready"), eq(providerAccounts.revision, revision),
    or(isNull(providerAccounts.writer), lte(providerAccounts.writerExpiresAt, now)),
  )).returning();
  return account ? { account, writer } : undefined;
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
  return db.transaction(async (tx) => {
    const account = (await lockProviderAccount(tx, scope, true))!;
    if (account.writerExpiresAt && account.writerExpiresAt > now) return undefined;
    const writer = crypto.randomUUID();
    await tx.update(providerAccounts).set({ state: "signed_out", writer, writerExpiresAt: until }).where(match(scope));
    return { writer };
  });
}
