import { and, eq, isNull, sql } from "drizzle-orm";
import { ModelGatewayProviderSchema, OwnerGatewayProviderSchema, type ExecutionIntent, type OwnerGatewayProvider, type OwnerProviderGrantBody, type ModelGatewayProvider, type ModelGatewayMode, type RunLease, type SharedProviderQuota } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { runProviderTransaction } from "../provider-transactions.ts";
import { botComputers, botComputerSessions, bots, hostMemberProviders, ownerProviderGrants, ownerProviderRuns, runs, sharedProviderQuotas, threads } from "../schema.ts";
import { hasActorAccess } from "./actor-access.ts";
import { getHostOwnerId, getUserRole, hostOwnerIdSelection, recordAuthEvent } from "./auth.ts";
import { getAccessibleBot, hasActiveBotAccess, hasSharedCliAccess } from "./host-access.ts";
import { insertAuditEvent } from "./audit.ts";
import { getPersonalGatewaySelection, getReadyPersonalGatewayRevision } from "./gateway-provider-accounts.ts";
import { getProviderAccount } from "./provider-accounts.ts";
import { requestRunStop } from "./run-leases.ts";

export type OwnerProviderRunScope = RunLease & {
  botId: string; provider: ModelGatewayProvider; mode: ModelGatewayMode; credentialRevision: string | number; deployment?: string;
  generation: number; computerFence: number; sessionId: string;
};

async function lockGrant(tx: DbTransaction, userId: string, provider: ModelGatewayProvider) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"ownbot.owner-provider:" + userId + ":" + provider}, 0))`);
}

export async function getOwnerProviderGrant(db: Db | DbTransaction, userId: string, provider: OwnerGatewayProvider) {
  const [grant] = await db.select().from(ownerProviderGrants).where(and(
    eq(ownerProviderGrants.ownerId, hostOwnerIdSelection), eq(ownerProviderGrants.userId, userId), eq(ownerProviderGrants.provider, provider),
  ));
  return grant;
}

export async function verifyOwnerProviderAdmission(tx: DbTransaction, userId: string, provider: ModelGatewayProvider, botId: string) {
  if (await getHostOwnerId(tx) === userId) return true;
  const [privateBot] = await tx.select({ id: bots.id }).from(bots).where(and(
    eq(bots.id, botId), eq(bots.userId, userId), eq(bots.memberPrivate, true), eq(bots.provider, provider),
  ));
  if (privateBot && (await getProviderAccount(tx, { userId, provider }))?.state === "ready") return true;
  await lockGrant(tx, userId, provider);
  const ownerProvider = OwnerGatewayProviderSchema.safeParse(provider);
  if (ownerProvider.success && await getOwnerProviderGrant(tx, userId, ownerProvider.data)) return true;
  return hasSharedCliAccess(tx, { userId, botId }, provider);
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
      const saved = { ...grant, revision, model: grant.model === undefined ? current?.model ?? null : grant.model, dailyRunLimit: grant.dailyRunLimit ?? null, concurrentRunLimit: grant.concurrentRunLimit ?? null };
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

async function providerUsage(db: Db | DbTransaction, ownerId: string, userId: string, provider: ModelGatewayProvider, mode: ModelGatewayMode) {
  const [row] = await db.execute<{ dailyRuns: number; activeRuns: number; resetsAt: string }>(sql`
    select
      (select count(*)::int from audit_events a
       where a.user_id = ${userId} and a.event_type = 'provider.owner_credential_used'
         and a.target->>'provider' = ${provider}
         and ${mode === "shared" ? sql`a.target->>'ownerProviderMode' = 'shared' and a.target->>'ownerId' = ${ownerId}`
           : sql`a.target->>'ownerProviderMode' in ('owner_api_key', 'owner_subscription')`}
         and a.created_at >= date_trunc('day', now(), 'UTC')) as "dailyRuns",
      (select count(*)::int from owner_provider_runs p join runs r on r.thread_id = p.thread_id and r.id = p.run_id
       where p.user_id = ${userId} and p.provider = ${provider}
         and ${mode === "shared" ? sql`p.mode = 'shared' and p.owner_id = ${ownerId}`
           : sql`p.mode in ('owner_api_key', 'owner_subscription')`}
         and r.status = 'running'
         and r.stop_requested_at is null and r.lease_until > clock_timestamp()) as "activeRuns",
      ((date_trunc('day', now() at time zone 'UTC') + interval '1 day') at time zone 'UTC')::text as "resetsAt"
  `);
  return { ...row!, resetsAt: new Date(row!.resetsAt).toISOString() };
}

export async function listOwnerProviderUsage(db: Db, userId: string, currentOwner?: string | null) {
  const ownerId = currentOwner === undefined ? await getHostOwnerId(db) : currentOwner;
  if (!ownerId) return [];
  const grants = await db.select().from(ownerProviderGrants).where(and(eq(ownerProviderGrants.ownerId, ownerId), eq(ownerProviderGrants.userId, userId)));
  return Promise.all(grants.map(async ({ provider, mode, model, dailyRunLimit, concurrentRunLimit }) => ({
    provider, mode, model, dailyRunLimit, concurrentRunLimit, ...await providerUsage(db, ownerId, userId, provider, mode),
  })));
}

async function sharedQuota(db: Db | DbTransaction, ownerId: string, userId: string, provider: ModelGatewayProvider) {
  const [quota] = await db.select().from(sharedProviderQuotas).where(and(
    eq(sharedProviderQuotas.ownerId, ownerId), eq(sharedProviderQuotas.userId, userId), eq(sharedProviderQuotas.provider, provider),
  ));
  return quota;
}

export async function listSharedProviderUsage(db: Db, userId: string, showAll = false, currentOwner?: string | null) {
  const ownerId = currentOwner === undefined ? await getHostOwnerId(db) : currentOwner;
  if (!ownerId) return [];
  const providers = await db.select({
    provider: hostMemberProviders.provider,
    dailyRunLimit: sharedProviderQuotas.dailyRunLimit,
    concurrentRunLimit: sharedProviderQuotas.concurrentRunLimit,
  }).from(hostMemberProviders).leftJoin(sharedProviderQuotas, and(eq(sharedProviderQuotas.ownerId, ownerId),
    eq(sharedProviderQuotas.userId, userId), eq(sharedProviderQuotas.provider, hostMemberProviders.provider)));
  return Promise.all(providers.flatMap(({ provider, dailyRunLimit, concurrentRunLimit }) => {
    const parsed = ModelGatewayProviderSchema.safeParse(provider);
    if (!parsed.success || (!showAll && dailyRunLimit === null && concurrentRunLimit === null)) return [];
    return [providerUsage(db, ownerId, userId, parsed.data, "shared").then((usage) => ({
      provider: parsed.data, mode: "shared" as const, dailyRunLimit, concurrentRunLimit, ...usage,
    }))];
  }));
}

export async function changeSharedProviderQuota(db: Db, ownerId: string, userId: string, provider: ModelGatewayProvider, quota: SharedProviderQuota) {
  return db.transaction(async (tx) => {
    if (await getHostOwnerId(tx) !== ownerId) return "forbidden";
    await lockGrant(tx, userId, provider);
    const role = await getUserRole(tx, userId);
    const [enabled] = await tx.select().from(hostMemberProviders).where(eq(hostMemberProviders.provider, provider)).for("share");
    if (!role || role === "owner" || !enabled || !await hasActorAccess(tx, userId)) return "not_found";
    await tx.insert(sharedProviderQuotas).values({ ownerId, userId, provider, ...quota }).onConflictDoUpdate({
      target: [sharedProviderQuotas.ownerId, sharedProviderQuotas.userId, sharedProviderQuotas.provider], set: quota,
    });
    await recordAuthEvent(tx, { type: "person.member_provider_changed", userId: ownerId, personId: userId, target: {
      provider, ownerProviderMode: "shared", dailyRunLimit: String(quota.dailyRunLimit), concurrentRunLimit: String(quota.concurrentRunLimit),
    } });
    return "ok";
  });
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

export async function authorizePersonalGatewayAccount(db: Db | DbTransaction, scope: {
  deployment?: string; userId: string; provider: ModelGatewayProvider; credentialRevision: string | number;
}) {
  return scope.deployment !== undefined && typeof scope.credentialRevision === "number" &&
    await hasActorAccess(db, scope.userId) &&
    (!await getHostOwnerId(db) || !!await getUserRole(db, scope.userId)) &&
    await getReadyPersonalGatewayRevision(db, scope, scope.deployment) === scope.credentialRevision;
}

async function personalGatewayBotAccess(db: Db | DbTransaction, scope: OwnerProviderRunScope) {
  const bot = await getAccessibleBot(db, scope);
  return !!bot && !bot.archivedAt && bot.runtimeKind === "cli" && bot.provider === scope.provider;
}

export async function authorizeOwnerProviderProbe(db: Db, scope: OwnerProviderRunScope) {
  const personal = scope.mode === "personal_gateway";
  const ownerId = personal ? undefined : await getHostOwnerId(db);
  if (!await currentComputerSession(db, scope, true)) return false;
  if (!personal && (!ownerId || !await hasActorAccess(db, scope.userId))) return false;
  if (!personal && scope.deployment && await getPersonalGatewaySelection(db, scope, scope.deployment)) return false;
  if (!personal && scope.mode !== "shared") return ownerId === scope.userId && await hasActiveBotAccess(db, scope);
  const [thread] = await db.select({ id: threads.id }).from(threads).where(and(
    eq(threads.userId, scope.userId), eq(threads.id, scope.threadId), eq(threads.botId, scope.botId),
  ));
  if (!thread) return false;
  if (personal) return await personalGatewayBotAccess(db, scope) && await authorizePersonalGatewayAccount(db, scope);
  if (!ownerId || !await hasSharedCliAccess(db, scope, scope.provider)) return false;
  // Probes have no durable run reservation. Quota-limited members need an admitted run.
  const quota = await sharedQuota(db, ownerId, scope.userId, scope.provider);
  return !quota?.dailyRunLimit && !quota?.concurrentRunLimit;
}

async function currentRun(db: Db | DbTransaction, scope: OwnerProviderRunScope) {
  const [row] = await db.select({
    id: runs.id, createdAt: runs.createdAt,
    personal: sql<ExecutionIntent["bot"]["personalProvider"] | null>`${runs.executionIntent}->'bot'->'personalProvider'`,
  }).from(runs)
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
    if (admit && scope.mode !== "personal_gateway") await lockGrant(tx, scope.userId, scope.provider);
    const run = await currentRun(tx, scope);
    if (!run || !await currentComputerSession(tx, scope)) return false;
    const pinned = run.personal;
    if (scope.mode === "personal_gateway") {
      return pinned?.mode === scope.mode && pinned.deployment === scope.deployment && pinned.revision === scope.credentialRevision &&
        await personalGatewayBotAccess(tx, scope) && await authorizePersonalGatewayAccount(tx, scope);
    }
    if (pinned || typeof scope.credentialRevision !== "string" ||
        (scope.deployment && await getPersonalGatewaySelection(tx, scope, scope.deployment)) ||
        !await hasActorAccess(tx, scope.userId) || !await hasActiveBotAccess(tx, scope)) return false;
    const ownerId = await getHostOwnerId(tx);
    const shared = scope.mode === "shared";
    const own = ownerId === scope.userId;
    const ownerProvider = OwnerGatewayProviderSchema.safeParse(scope.provider);
    const grant = !shared && !own && ownerProvider.success ? await getOwnerProviderGrant(tx, scope.userId, ownerProvider.data) : undefined;
    if (shared) {
      const [enabled] = await tx.select({ provider: hostMemberProviders.provider }).from(hostMemberProviders).where(and(
        eq(hostMemberProviders.provider, scope.provider),
        // Compare the current enablement with the run timestamp at Postgres precision.
        sql`${hostMemberProviders.enabledAt} <= (select ${runs.createdAt} from ${runs}
          where ${runs.id} = ${scope.runId} and ${runs.threadId} = ${scope.threadId})`,
      )).for("share");
      if (!ownerId || !enabled || !await hasSharedCliAccess(tx, scope, scope.provider)) return false;
    } else if ((scope.mode !== "owner_api_key" && !ownerProvider.success) ||
      (!own && (!grant || grant.mode !== scope.mode || run.createdAt < grant.grantedAt))) return false;
    const revision = grant?.revision ?? null;
    const prior = await reservation(tx, scope);
    if (prior) return prior.provider === scope.provider && prior.mode === scope.mode && (!shared || prior.ownerId === ownerId) &&
      prior.grantRevision === revision && prior.credentialRevision === scope.credentialRevision;
    if (!admit) return false;
    const quota = shared && ownerId ? await sharedQuota(tx, ownerId, scope.userId, scope.provider) : grant;
    if (ownerId && (quota?.dailyRunLimit || quota?.concurrentRunLimit)) {
      const usage = await providerUsage(tx, ownerId, scope.userId, scope.provider, scope.mode);
      if ((quota.dailyRunLimit && usage.dailyRuns >= quota.dailyRunLimit) ||
          (quota.concurrentRunLimit && usage.activeRuns >= quota.concurrentRunLimit)) return false;
    }
    await tx.insert(ownerProviderRuns).values({
      ownerId, userId: scope.userId, threadId: scope.threadId, runId: scope.runId, provider: scope.provider, mode: scope.mode,
      grantRevision: revision, credentialRevision: scope.credentialRevision,
    });
    await insertAuditEvent(tx, {
      userId: scope.userId, botId: scope.botId, threadId: scope.threadId, runId: scope.runId, initiatorKind: "system",
      eventType: "provider.owner_credential_used", action: "provider.owner_credential_used", intent: "fetch",
      decision: "allow", decisionSource: "configuration", carriedOut: true, target: {
        provider: scope.provider, ownerProviderMode: scope.mode, ...(shared && ownerId ? { ownerId } : {}), credentialRevision: scope.credentialRevision,
      },
    });
    return true;
  });
}

const ownerProviderRefreshKey = (provider: OwnerGatewayProvider) => "ownbot.owner-provider.refresh:" + provider;

export async function lockOwnerProviderRefresh(tx: DbTransaction, provider: OwnerGatewayProvider) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ownerProviderRefreshKey(provider)}, 0))`);
}

export function withOwnerProviderRefreshLease<T>(db: Db, provider: OwnerGatewayProvider, refresh: () => Promise<T>): Promise<T> {
  return runProviderTransaction(db, ownerProviderRefreshKey(provider), async (tx) => {
    await lockOwnerProviderRefresh(tx, provider);
    return refresh();
  });
}
