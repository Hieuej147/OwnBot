import { and, eq, isNull, sql } from "drizzle-orm";
import type { OwnerGatewayProvider, OwnerProviderGrantBody, OwnerProviderMode, RunLease } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { botComputers, botComputerSessions, bots, ownerProviderGrants, ownerProviderRuns, runs, threads } from "../schema.ts";
import { hasActorAccess } from "./actor-access.ts";
import { getHostOwnerId, getUserRole, recordAuthEvent } from "./auth.ts";
import { hasActiveBotAccess } from "./host-access.ts";
import { insertAuditEvent } from "./audit.ts";
import { getProviderAccount } from "./provider-accounts.ts";
import { requestRunStop } from "./run-leases.ts";

export type OwnerProviderRunScope = RunLease & {
  botId: string; provider: OwnerGatewayProvider; mode: OwnerProviderMode; credentialRevision: string;
  generation: number; computerFence: number; sessionId: string;
};

async function lockGrant(tx: DbTransaction, userId: string, provider: OwnerGatewayProvider) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"ownbot.owner-provider:" + userId + ":" + provider}, 0))`);
}

export async function getOwnerProviderGrant(db: Db | DbTransaction, userId: string, provider: OwnerGatewayProvider) {
  const ownerId = await getHostOwnerId(db);
  if (!ownerId) return;
  const [grant] = await db.select().from(ownerProviderGrants).where(and(
    eq(ownerProviderGrants.ownerId, ownerId), eq(ownerProviderGrants.userId, userId), eq(ownerProviderGrants.provider, provider),
  ));
  return grant;
}

export async function verifyOwnerProviderAdmission(tx: DbTransaction, userId: string, provider: OwnerGatewayProvider, botId: string) {
  if (await getHostOwnerId(tx) === userId) return true;
  const [privateBot] = await tx.select({ id: bots.id }).from(bots).where(and(
    eq(bots.id, botId), eq(bots.userId, userId), eq(bots.memberPrivate, true), eq(bots.provider, provider),
  ));
  if (privateBot && (await getProviderAccount(tx, { userId, provider }))?.state === "ready") return true;
  await lockGrant(tx, userId, provider);
  return Boolean(await getOwnerProviderGrant(tx, userId, provider));
}

export async function changeOwnerProviderGrant(db: Db, ownerId: string, userId: string, provider: OwnerGatewayProvider, grant?: OwnerProviderGrantBody) {
  return db.transaction(async (tx) => {
    if (await getHostOwnerId(tx) !== ownerId) return "forbidden";
    await lockGrant(tx, userId, provider);
    const role = await getUserRole(tx, userId);
    if (!role || role === "owner" || (grant && !await hasActorAccess(tx, userId))) return "not_found";
    const key = { ownerId, userId, provider };
    const current = await getOwnerProviderGrant(tx, userId, provider);
    if (grant) {
      const revision = current?.mode === grant.mode ? current.revision : crypto.randomUUID();
      const saved = { ...grant, revision, dailyRunLimit: grant.dailyRunLimit ?? null, concurrentRunLimit: grant.concurrentRunLimit ?? null };
      await tx.insert(ownerProviderGrants).values({ ...key, ...saved }).onConflictDoUpdate({
        target: [ownerProviderGrants.ownerId, ownerProviderGrants.userId, ownerProviderGrants.provider],
        set: saved,
      });
      await recordAuthEvent(tx, { type: "person.owner_provider_granted", userId: ownerId, personId: userId, target: {
        provider, ownerProviderMode: grant.mode, termsVersion: String(grant.termsVersion),
        dailyRunLimit: String(saved.dailyRunLimit), concurrentRunLimit: String(saved.concurrentRunLimit),
      } });
    } else if (current) {
      await tx.delete(ownerProviderGrants).where(eq(ownerProviderGrants.revision, current.revision));
      await recordAuthEvent(tx, { type: "person.owner_provider_revoked", userId: ownerId, personId: userId, target: { provider, ownerProviderMode: current.mode } });
    }
    if (current && current.mode !== grant?.mode) {
      const pending = await tx.select({ userId: threads.userId, threadId: threads.id, runId: runs.id }).from(runs)
        .innerJoin(threads, eq(runs.threadId, threads.id))
        .where(and(eq(threads.userId, userId), isNull(runs.stopRequestedAt),
          sql`${runs.status} in ('queued', 'leased', 'running') and ${runs.executionIntent}->'bot'->>'provider' = ${provider}
            and ${runs.executionIntent}->'bot'->'personalProvider' is null`))
        .orderBy(threads.id, runs.id);
      for (const scope of pending) await requestRunStop(tx, scope);
    }
    return "ok";
  });
}

async function providerUsage(db: Db | DbTransaction, userId: string, provider: OwnerGatewayProvider) {
  const [row] = await db.execute<{ dailyRuns: number; activeRuns: number; resetsAt: string }>(sql`
    select
      (select count(*)::int from audit_events a
       where a.user_id = ${userId} and a.event_type = 'provider.owner_credential_used'
         and a.target->>'provider' = ${provider} and a.created_at >= date_trunc('day', now(), 'UTC')) as "dailyRuns",
      (select count(*)::int from owner_provider_runs p join runs r on r.thread_id = p.thread_id and r.id = p.run_id
       where p.user_id = ${userId} and p.provider = ${provider} and r.status = 'running'
         and r.stop_requested_at is null and r.lease_until > clock_timestamp()) as "activeRuns",
      ((date_trunc('day', now() at time zone 'UTC') + interval '1 day') at time zone 'UTC')::text as "resetsAt"
  `);
  return { ...row!, resetsAt: new Date(row!.resetsAt).toISOString() };
}

export async function listOwnerProviderUsage(db: Db, userId: string) {
  const ownerId = await getHostOwnerId(db);
  if (!ownerId) return [];
  const grants = await db.select().from(ownerProviderGrants).where(and(eq(ownerProviderGrants.ownerId, ownerId), eq(ownerProviderGrants.userId, userId)));
  return Promise.all(grants.map(async ({ provider, mode, dailyRunLimit, concurrentRunLimit }) => ({
    provider, mode, dailyRunLimit, concurrentRunLimit, ...await providerUsage(db, userId, provider),
  })));
}

async function currentComputerSession(db: Db | DbTransaction, scope: OwnerProviderRunScope, probe = false) {
  const [row] = await db.select({ id: botComputerSessions.id }).from(botComputerSessions)
    .innerJoin(botComputers, and(eq(botComputers.userId, scope.userId), eq(botComputers.botId, scope.botId),
      eq(botComputers.generation, scope.generation), eq(botComputers.fence, scope.computerFence),
      eq(botComputers.state, "running"), eq(botComputers.revocationPending, false), eq(botComputers.dirty, false)))
    .where(and(eq(botComputerSessions.id, scope.sessionId), eq(botComputerSessions.runId, scope.runId),
      eq(botComputerSessions.userId, botComputers.userId), eq(botComputerSessions.botId, botComputers.botId),
      eq(botComputerSessions.generation, botComputers.generation), eq(botComputerSessions.fence, botComputers.fence),
      probe ? eq(botComputerSessions.lane, "background") : undefined,
      sql`${botComputerSessions.leaseUntil} > clock_timestamp()`));
  return Boolean(row);
}

export async function authorizeOwnerProviderProbe(db: Db, scope: OwnerProviderRunScope) {
  return await getHostOwnerId(db) === scope.userId && await hasActorAccess(db, scope.userId) &&
    await hasActiveBotAccess(db, scope) && await currentComputerSession(db, scope, true);
}

async function currentRun(db: Db | DbTransaction, scope: OwnerProviderRunScope) {
  const [row] = await db.select({ id: runs.id, createdAt: runs.createdAt }).from(runs)
    .innerJoin(threads, and(eq(threads.id, runs.threadId), eq(threads.userId, scope.userId), eq(threads.botId, scope.botId)))
    .where(and(eq(runs.id, scope.runId), eq(runs.threadId, scope.threadId), eq(runs.leaseFence, scope.fence), eq(runs.leaseOwner, scope.owner),
      eq(runs.status, "running"), isNull(runs.stopRequestedAt),
      sql`${runs.leaseUntil} > clock_timestamp() and ${runs.executionIntent}->'bot'->>'provider' = ${scope.provider}`));
  return row;
}

async function reservation(db: Db | DbTransaction, scope: OwnerProviderRunScope) {
  const [row] = await db.select().from(ownerProviderRuns).where(and(
    eq(ownerProviderRuns.userId, scope.userId), eq(ownerProviderRuns.threadId, scope.threadId), eq(ownerProviderRuns.runId, scope.runId),
  ));
  return row;
}

export async function authorizeOwnerProviderRun(db: Db, scope: OwnerProviderRunScope, admit = false) {
  return db.transaction(async (tx) => {
    if (admit) await lockGrant(tx, scope.userId, scope.provider);
    const run = await currentRun(tx, scope);
    if (!run || !await hasActorAccess(tx, scope.userId) || !await hasActiveBotAccess(tx, scope) ||
        !await currentComputerSession(tx, scope)) return false;
    const own = await getHostOwnerId(tx) === scope.userId;
    const grant = own ? undefined : await getOwnerProviderGrant(tx, scope.userId, scope.provider);
    if (!own && (!grant || grant.mode !== scope.mode || run.createdAt < grant.grantedAt)) return false;
    const revision = grant?.revision ?? null;
    const prior = await reservation(tx, scope);
    if (prior) return prior.provider === scope.provider && prior.mode === scope.mode &&
      prior.grantRevision === revision && prior.credentialRevision === scope.credentialRevision;
    if (!admit) return false;
    if (grant?.dailyRunLimit || grant?.concurrentRunLimit) {
      const usage = await providerUsage(tx, scope.userId, scope.provider);
      if ((grant.dailyRunLimit && usage.dailyRuns >= grant.dailyRunLimit) ||
          (grant.concurrentRunLimit && usage.activeRuns >= grant.concurrentRunLimit)) return false;
    }
    await tx.insert(ownerProviderRuns).values({
      userId: scope.userId, threadId: scope.threadId, runId: scope.runId, provider: scope.provider, mode: scope.mode,
      grantRevision: revision, credentialRevision: scope.credentialRevision,
    });
    await insertAuditEvent(tx, {
      userId: scope.userId, botId: scope.botId, threadId: scope.threadId, runId: scope.runId, initiatorKind: "system",
      eventType: "provider.owner_credential_used", action: "provider.owner_credential_used", intent: "fetch",
      decision: "allow", decisionSource: "configuration", carriedOut: true, target: {
        provider: scope.provider, ownerProviderMode: scope.mode, credentialRevision: scope.credentialRevision,
      },
    });
    return true;
  });
}

export function withOwnerProviderRefreshLease<T>(db: Db, provider: OwnerGatewayProvider, refresh: () => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"ownbot.owner-provider.refresh:" + provider}, 0))`);
    return refresh();
  });
}
