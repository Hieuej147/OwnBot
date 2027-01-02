import type { ModelGatewayProvider } from "@ownbot/contracts";
import { and, count, eq, getTableColumns, gt, lte, sql } from "drizzle-orm";
import type { Db, DbTransaction } from "../client.ts";
import { runProviderTransaction } from "../provider-transactions.ts";
import { gatewaySignInFlows as flows } from "../schema.ts";

export type GatewayAccountScope = { deployment: string; userId: string; provider: ModelGatewayProvider };

export type GatewaySignInFlowRow = typeof flows.$inferSelect;
export type GatewaySignInFlowData = Omit<GatewaySignInFlowRow, keyof GatewayAccountScope>;
export type GatewaySignInFence = { id: string; leaseId: string };
type FlowScope = Omit<GatewayAccountScope, "provider"> & Pick<GatewaySignInFlowRow, "provider">;

const clock = sql`floor(extract(epoch from clock_timestamp()) * 1000)::bigint`;
const { deployment: _deployment, userId: _userId, provider: _provider, ...flowColumns } = getTableColumns(flows);
const scoped = (scope: GatewayAccountScope) => and(
  eq(flows.deployment, scope.deployment), eq(flows.userId, scope.userId), sql`${flows.provider} = ${scope.provider}`,
);

export async function gatewaySignInTime(tx: DbTransaction) {
  const [row] = await tx.execute<{ now: string }>(sql`select ${clock} as now`);
  return Number(row!.now);
}

// Flow mutations and account publication take the same account lease.
export async function readGatewaySignInFlow(tx: DbTransaction, scope: GatewayAccountScope) {
  const [flow] = await tx.select(flowColumns).from(flows).where(scoped(scope)).for("update");
  return flow;
}

export async function saveGatewaySignInFlow(tx: DbTransaction, scope: FlowScope, flow: GatewaySignInFlowData) {
  await tx.insert(flows).values({ ...scope, ...flow }).onConflictDoUpdate({
    target: [flows.userId, flows.provider, flows.deployment], set: flow,
  });
}

export async function removeGatewaySignInFlow(tx: DbTransaction, scope: GatewayAccountScope) {
  await tx.delete(flows).where(scoped(scope));
}

export async function removeActorGatewaySignInFlows(tx: DbTransaction, userId: string) {
  await tx.delete(flows).where(eq(flows.userId, userId));
}

export async function allowGatewaySignInStart(tx: DbTransaction, deployment: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"ownbot.gateway-sign-in-capacity:" + deployment}, 0))`);
  const [active] = await tx.select({ count: count() }).from(flows).where(and(
    eq(flows.deployment, deployment), gt(flows.expiresAt, clock), sql`${flows.status} <> 'ready'`,
  ));
  return active!.count < 1024;
}

export async function checkGatewaySignInFence(tx: DbTransaction, scope: GatewayAccountScope, fence: GatewaySignInFence) {
  const [row] = await tx.select({ id: flows.id }).from(flows).where(and(
    scoped(scope), eq(flows.id, fence.id), eq(flows.leaseId, fence.leaseId),
    gt(flows.expiresAt, clock), gt(flows.leaseUntil, clock),
  )).for("update");
  return !!row;
}

export async function completeGatewaySignInFlow(tx: DbTransaction, scope: GatewayAccountScope, fence: GatewaySignInFence) {
  await tx.update(flows).set({
    status: "ready", deviceSecret: null, leaseId: null, leaseUntil: null,
  }).where(and(scoped(scope), eq(flows.id, fence.id), eq(flows.leaseId, fence.leaseId)));
}

export async function cleanupGatewaySignInFlows(db: Db, deployment: string) {
  await db.delete(flows).where(and(eq(flows.deployment, deployment), lte(flows.expiresAt, clock)));
}

export function withGatewaySignInKeyLock<T>(db: Db, deployment: string, work: () => Promise<T>) {
  const key = "ownbot.gateway-sign-in-key:" + deployment;
  return runProviderTransaction(db, key, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    return work();
  });
}
