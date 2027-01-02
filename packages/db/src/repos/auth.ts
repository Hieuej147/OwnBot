import { recordUserComputerRevocation } from "./user-computers.ts";
import { and, desc, eq, exists, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { AUTH_AUDIT_EVENT_TYPES, type AuthAuditEventType, type AuditTarget, type UserRole } from "@ownbot/contracts";
import { publishChanges, type Db, type DbTransaction } from "../client.ts";
import { accounts, auditEvents, bots, hostDeviceKeys, revokedAccess, schedules, sessions, tasks, threads, userRoles, users } from "../schema.ts";
import { insertAuditEvent } from "./audit.ts";
import { pauseRoutines } from "./routine-pauses.ts";
import { activeBotAccessCondition } from "./host-access.ts";
import { actorAccessCondition, lockActorRevocation, notifyActorRevoked } from "./actor-access.ts";
import { disconnectGatewayAccountsForRevocation } from "./gateway-provider-accounts.ts";
import { cleanUpActorAccess } from "./offboarding.ts";
import { publishThreadVisibilityChanges } from "./thread-changes.ts";
import { cancelTaskContinuations } from "./task-continuations.ts";

/** One spelling of an address for every comparison (revoked list, configured admins). */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * A sign-in audit row has no bot. `userId` is whose action it was,
 * `personId` whom it was about. A refusal is a deny that was not carried out; the configuration
 * granting admin is the system's own act. Never an address or a token.
 */
export async function recordAuthEvent(
  db: Db | DbTransaction,
  input: { type: AuthAuditEventType; userId: string; personId?: string; role?: UserRole; reason?: string; target?: AuditTarget },
): Promise<void> {
  const refused = input.type === "session.refused";
  const bySystem = input.type === "person.admin_by_configuration" || input.type === "person.owner_bootstrapped" || input.type === "person.owner_identity_linked";
  await insertAuditEvent(db, {
    userId: input.userId,
    botId: null,
    threadId: null,
    runId: null,
    toolCallId: null,
    initiatorKind: bySystem ? "system" : "person",
    eventType: input.type,
    action: input.type,
    intent: "write",
    target: { ...input.target, ...(input.personId ? { personId: input.personId } : {}), ...(input.role ? { role: input.role } : {}), ...(input.reason ? { reason: input.reason } : {}) },
    decision: refused ? "deny" : "allow",
    decisionSource: bySystem ? "configuration" : "user_request",
    ruleId: null,
    ruleLabel: null,
    carriedOut: !refused,
    decidedEventId: null,
    errorName: null,
  });
}

/** The person's roles; empty for somebody nobody gave one (the guard refuses them). */
export async function rolesForUser(db: Db, userId: string): Promise<UserRole[]> {
  const rows = await db.select({ role: userRoles.role }).from(userRoles).where(eq(userRoles.userId, userId));
  return rows.map((row) => row.role);
}

export async function getUserRole(db: Db | DbTransaction, userId: string): Promise<UserRole | undefined> {
  const [row] = await db.select({ role: userRoles.role }).from(userRoles).where(eq(userRoles.userId, userId));
  return row?.role;
}

export async function getHostOwnerId(db: Db | DbTransaction): Promise<string | undefined> {
  const [owner] = await db.select({ id: userRoles.userId }).from(userRoles).where(eq(userRoles.role, "owner"));
  return owner?.id;
}

export async function lockHostOwner(tx: DbTransaction): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('ownbot.host.owner'))`);
}

/** The caller verified the configured identity or is preparing the existing local owner. */
export async function claimHostOwner(db: Db | DbTransaction, userId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockHostOwner(tx);
    const ownerId = await getHostOwnerId(tx);
    if (ownerId) return ownerId === userId;
    await setUserRole(tx, userId, "owner");
    await recordAuthEvent(tx, { type: "person.owner_bootstrapped", userId, personId: userId, role: "owner" });
    return true;
  });
}

export async function setUserRole(db: Db | DbTransaction, userId: string, role: UserRole): Promise<void> {
  await db.insert(userRoles).values({ userId, role }).onConflictDoUpdate({
    target: userRoles.userId,
    set: { role },
  });
}

/** Records a role change in the same transaction as the membership update. */
export async function changePersonRole(db: Db, input: { actorId: string; personId: string; role: Exclude<UserRole, "owner"> }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, input.personId)).for("no key update");
    if (!user) return false;
    const previous = await getUserRole(tx, input.personId);
    const losesManagerAccess = input.role === "member" && previous === "admin" && await getHostOwnerId(tx) !== undefined;
    await setUserRole(tx, input.personId, input.role);
    if (losesManagerAccess) await cancelTaskContinuations(tx, sql`${tasks.userId} = ${input.personId} and not exists (
      select 1 from ${bots} where ${bots.id} = ${tasks.botId} and ${activeBotAccessCondition(input.personId)}
    )`);
    if (input.role === "member") await pauseRoutines(tx, sql`${schedules.userId} = ${input.personId} and (
      ${schedules.webhookEnabled} or ${schedules.githubEnabled} or ${schedules.messageProvider} is not null or not exists (
        select 1 from ${bots} where ${bots.id} = ${schedules.botId} and ${activeBotAccessCondition(input.personId)}
      ))`, input.actorId, "access_revoked");
    await recordAuthEvent(tx, { type: "person.role_changed", userId: input.actorId, personId: input.personId, role: input.role });
    if (previous === "admin" && input.role === "member") await notifyActorRevoked(tx, input.personId, "feed");
    await publishChanges(tx, [{ userIds: [input.personId], change: { topic: "bots" } }]);
    if (previous !== input.role) await publishThreadVisibilityChanges(tx, eq(threads.userId, input.personId));
    return true;
  });
}

/** The user's address, or undefined when there is no such user. */
export async function getUserEmail(db: Db, userId: string): Promise<string | undefined> {
  const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
  return user?.email;
}

/** What a sign-in decision needs about a person: the address, whether a provider verified it, and which providers they sign in with. */
export async function getSignInIdentity(db: Db, userId: string, sessionId?: string) {
  const [user] = await db.select({ email: users.email, emailVerified: users.emailVerified, authEpoch: users.authEpoch })
    .from(users).where(and(eq(users.id, userId), sessionId === undefined ? undefined : exists(
      db.select({ id: sessions.id }).from(sessions).where(and(browserSessionUser, currentBrowserSession(db, userId, sessionId))),
    ))).limit(1);
  if (!user) return undefined;
  const linked = await db.select({ providerId: accounts.providerId }).from(accounts).where(eq(accounts.userId, userId));
  return { ...user, providers: linked.map((account) => account.providerId) };
}

function currentBrowserSession(db: Db | DbTransaction, userId: string, sessionId: string) {
  return and(eq(sessions.id, sessionId), eq(sessions.userId, userId), gt(sessions.expiresAt, sql`clock_timestamp()`),
    actorAccessCondition(userId), or(isNull(sessions.deviceId), exists(
      db.select({ id: hostDeviceKeys.id }).from(hostDeviceKeys).where(and(
        eq(hostDeviceKeys.id, sessions.deviceId), eq(hostDeviceKeys.userId, userId),
        gt(hostDeviceKeys.expiresAt, sql`clock_timestamp()`),
      )),
    )));
}

const browserSessionUser = and(eq(users.id, sessions.userId), eq(users.authEpoch, sessions.authEpoch));

/** A session created by a sign-in that crossed a revoke stays invalid even after restore. */
export async function isCurrentBrowserSession(db: Db | DbTransaction, userId: string, sessionId: string): Promise<boolean> {
  const [row] = await db.select({ id: sessions.id }).from(sessions)
    .innerJoin(users, browserSessionUser).where(currentBrowserSession(db, userId, sessionId));
  return row !== undefined;
}

export const hostOwnerIdSelection = sql<string | null>`(select ${userRoles.userId} from ${userRoles} where ${userRoles.role} = 'owner')`;

export async function getBrowserSessionAccess(db: Db | DbTransaction, userId: string, sessionId: string) {
  const [access] = await db.select({ role: userRoles.role, hostOwnerId: hostOwnerIdSelection })
    .from(sessions).innerJoin(users, browserSessionUser)
    .leftJoin(userRoles, eq(userRoles.userId, users.id))
    .where(currentBrowserSession(db, userId, sessionId));
  return access;
}

export async function deleteBrowserSession(db: Db, userId: string, sessionId: string): Promise<void> {
  await db.delete(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)));
}

/** Whether an administrator removed this address. */
export async function isEmailRevoked(db: Db | DbTransaction, email: string): Promise<boolean> {
  const [row] = await db.select({ email: revokedAccess.email }).from(revokedAccess).where(eq(revokedAccess.email, normalizeEmail(email))).limit(1);
  return row !== undefined;
}

export class OffboardingCleanupError extends Error {
  constructor(cause: unknown) {
    super("Member access was revoked; local cleanup is pending", { cause });
    this.name = "OffboardingCleanupError";
  }
}

/** Commit the local deny and credential revocation before running retryable cleanup. */
export async function revokeUserAccess(db: Db, input: { userId: string; revokedBy: string }): Promise<boolean> {
  const email = await db.transaction(async (tx) => {
    const [user] = await tx.select({ email: users.email }).from(users).where(eq(users.id, input.userId)).for("no key update");
    if (!user || await getUserRole(tx, input.userId) === "owner") return undefined;
    await lockActorRevocation(tx, input.userId);
    const email = normalizeEmail(user.email);
    await tx.insert(revokedAccess).values({ email, revokedBy: input.revokedBy }).onConflictDoNothing();
    await tx.update(users).set({ authEpoch: sql`${users.authEpoch} + 1` }).where(eq(users.id, input.userId));
    await disconnectGatewayAccountsForRevocation(tx, input.userId);
    await tx.delete(sessions).where(eq(sessions.userId, input.userId));
    const devices = await tx.select({ id: hostDeviceKeys.id }).from(hostDeviceKeys)
      .where(eq(hostDeviceKeys.userId, input.userId)).for("update");
    for (const device of devices) await recordUserComputerRevocation(tx, input.userId, device.id);
    await tx.delete(hostDeviceKeys).where(eq(hostDeviceKeys.userId, input.userId));
    await recordAuthEvent(tx, { type: "person.access_revoked", userId: input.revokedBy, personId: input.userId });
    await notifyActorRevoked(tx, input.userId, "actor");
    await publishChanges(tx, [{ userIds: [input.userId], change: { topic: "bots" } }]);
    return email;
  });
  if (!email) return false;
  try {
    await db.transaction(async (tx) => {
      const [denial] = await tx.select().from(revokedAccess).where(eq(revokedAccess.email, email)).for("update");
      if (denial) await cleanUpActorAccess(tx, input.userId, input.revokedBy, email);
    });
  } catch (error) {
    throw new OffboardingCleanupError(error);
  }
  return true;
}

/** Lets a removed person sign in again (OpenBot restore), audited in the same transaction. False when there is no such user. */
export async function restoreUserAccess(db: Db, input: { userId: string; restoredBy: string }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [user] = await tx.select({ email: users.email }).from(users).where(eq(users.id, input.userId)).for("no key update");
    if (!user) return false;
    const email = normalizeEmail(user.email);
    const [denial] = await tx.select().from(revokedAccess).where(eq(revokedAccess.email, email)).for("update");
    if (denial) {
      try {
        await cleanUpActorAccess(tx, input.userId, denial.revokedBy, email);
      } catch (error) {
        throw new OffboardingCleanupError(error);
      }
      // A sign-in racing the initial deny may have produced a session that
      // was unusable while revoked. It cannot become usable on restore.
      await tx.delete(sessions).where(eq(sessions.userId, input.userId));
      await tx.delete(revokedAccess).where(eq(revokedAccess.email, email));
    }
    await recordAuthEvent(tx, { type: "person.access_restored", userId: input.restoredBy, personId: input.userId });
    return true;
  });
}

/** Records a sign-in time; never moves it back. */
export async function stampSignIn(db: Db, userId: string, at: Date): Promise<void> {
  await db
    .update(users)
    .set({ lastSignedInAt: sql`greatest(coalesce(${users.lastSignedInAt}, ${at.toISOString()}::timestamptz), ${at.toISOString()}::timestamptz)`, updatedAt: new Date() })
    .where(eq(users.id, userId));
}

export interface PersonRow {
  id: string;
  email: string;
  name: string | null;
  role: UserRole | null;
  revoked: boolean;
  lastSignedInAt: Date | null;
  createdAt: Date;
}

/** Everybody in this deployment, for an administrator (People): role (admin wins), removed or not. */
export async function listPeople(db: Db): Promise<PersonRow[]> {
  const rows = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      roles: sql<UserRole[]>`coalesce(array_agg(${userRoles.role}) filter (where ${userRoles.role} is not null), '{}')`,
      revoked: sql<boolean>`exists (select 1 from ${revokedAccess} where ${revokedAccess.email} = lower(${users.email}))`,
      lastSignedInAt: users.lastSignedInAt,
      createdAt: users.createdAt,
    })
    .from(users)
    .leftJoin(userRoles, eq(userRoles.userId, users.id))
    .groupBy(users.id)
    .orderBy(users.email);
  return rows.map(({ roles, ...row }) => ({ ...row, role: roles[0] ?? null }));
}

export interface AuthEventRow {
  id: string;
  type: AuthAuditEventType;
  at: Date;
  actor: { id: string; email: string | null };
  person: { id: string; email: string | null } | null;
  role: string | null;
  reason: string | null;
}

/** The sign-in trail of the whole deployment, newest first, for an administrator: never another kind of row. */
export async function listAuthEvents(db: Db, input: { limit: number }): Promise<AuthEventRow[]> {
  const rows = await db
    .select({
      id: auditEvents.id,
      type: auditEvents.eventType,
      at: auditEvents.createdAt,
      actorId: auditEvents.userId,
      actorEmail: sql<string | null>`(select ${users.email} from ${users} where ${users.id} = ${auditEvents.userId})`,
      personId: sql<string | null>`${auditEvents.target}->>'personId'`,
      personEmail: sql<string | null>`(select ${users.email} from ${users} where ${users.id}::text = ${auditEvents.target}->>'personId')`,
      role: sql<string | null>`${auditEvents.target}->>'role'`,
      reason: sql<string | null>`${auditEvents.target}->>'reason'`,
    })
    .from(auditEvents)
    .where(inArray(auditEvents.eventType, [...AUTH_AUDIT_EVENT_TYPES]))
    .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
    .limit(Math.min(Math.max(Math.trunc(input.limit), 1), 200));
  return rows.map((row) => ({
    id: row.id,
    type: row.type as AuthAuditEventType,
    at: row.at,
    actor: { id: row.actorId, email: row.actorEmail },
    person: row.personId ? { id: row.personId, email: row.personEmail } : null,
    role: row.role,
    reason: row.reason,
  }));
}
