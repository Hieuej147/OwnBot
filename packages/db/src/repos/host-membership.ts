import { recordUserComputerRevocation } from "./user-computers.ts";
import { publishBotChanges, publishManagerChange } from "./host-access.ts";
import { actorAccessCondition, lockActorAccess, notifyActorRevoked } from "./actor-access.ts";
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, exists, gt, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { AuditTarget, BotAccessLevel, ProviderId, UserRole } from "@ownbot/contracts";
import { mayManageHostRole, supportsSharedProvider } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { botComputers, bots, desktopSessionCodes, hostBotGrants, hostDeviceKeys, hostInvitations, hostMcpGrants, hostMemberProviders, mcpMemberCredentials, mcpServers, mobileSignInRequests, ownerProviderRuns, runs, schedules, sessions, tasks, threads, users, userRoles } from "../schema.ts";
import { requestRunStop } from "./run-leases.ts";
import { getHostOwnerId, getUserRole, hostOwnerIdSelection, isCurrentBrowserSession, isEmailRevoked, normalizeEmail, recordAuthEvent } from "./auth.ts";
import { pauseRoutines } from "./routine-pauses.ts";
import { cancelTaskContinuations } from "./task-continuations.ts";
import { invalidateBotComputers } from "./bot-computers.ts";
import { publishThreadVisibilityChanges } from "./thread-changes.ts";

const INVITATION_LIFETIME_MS = 24 * 60 * 60 * 1000;
const DEVICE_LIFETIME_MS = 90 * INVITATION_LIFETIME_MS;
const MOBILE_SIGN_IN_MINUTES = 10;
const newSecret = () => randomBytes(32).toString("base64url");
const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");

function invitationFields() {
  return { id: hostInvitations.id, email: hostInvitations.email, role: hostInvitations.role, expiresAt: hostInvitations.expiresAt };
}

function openInvitation(at: Date) {
  return and(isNull(hostInvitations.acceptedAt), isNull(hostInvitations.revokedAt), gt(hostInvitations.expiresAt, at));
}

function mayManageInvitation(actor: UserRole | undefined, role: "admin" | "member"): boolean {
  return actor !== undefined && mayManageHostRole(actor, role) && (role === "member" || actor === "owner");
}

export async function hasInvitation(db: Db, email: string): Promise<boolean> {
  const [invite] = await db.select({ id: hostInvitations.id }).from(hostInvitations)
    .where(and(eq(hostInvitations.email, normalizeEmail(email)), openInvitation(new Date()))).limit(1);
  return invite !== undefined;
}

export async function listHostInvitations(db: Db) {
  return db.select(invitationFields()).from(hostInvitations)
    .where(openInvitation(new Date()))
    .orderBy(desc(hostInvitations.expiresAt));
}

export async function createHostInvitation(db: Db, input: { actorId: string; role: "admin" | "member"; email: string }) {
  const email = normalizeEmail(input.email);
  const code = newSecret();
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, input.actorId)) return undefined;
    const actorRole = await getUserRole(tx, input.actorId);
    if (!mayManageInvitation(actorRole, input.role) || !await getHostOwnerId(tx)) return undefined;
    const [invitation] = await tx.insert(hostInvitations).values({
      email, role: input.role, codeHash: digest(code), createdBy: input.actorId,
      expiresAt: new Date(Date.now() + INVITATION_LIFETIME_MS),
    }).returning(invitationFields());
    await recordAuthEvent(tx, {
      type: "person.invitation_created", userId: input.actorId, role: input.role,
      target: { invitationId: invitation!.id },
    });
    await publishManagerChange(tx, { topic: "invitations" });
    return { ...invitation!, code };
  });
}

export async function revokeHostInvitation(db: Db, input: { actorId: string; id: string }): Promise<"revoked" | "not_found" | "forbidden"> {
  return db.transaction(async (tx) => {
    const now = new Date();
    const [row] = await tx.select(invitationFields()).from(hostInvitations)
      .where(and(eq(hostInvitations.id, input.id), openInvitation(now))).for("update");
    if (!row) return "not_found";
    const [actor] = await tx.select({ role: userRoles.role }).from(userRoles)
      .where(eq(userRoles.userId, input.actorId)).for("share");
    if (!mayManageInvitation(actor?.role, row.role)) return "forbidden";
    await tx.update(hostInvitations).set({ revokedAt: now }).where(eq(hostInvitations.id, row.id));
    await recordAuthEvent(tx, { type: "person.invitation_revoked", userId: input.actorId, target: { invitationId: row.id } });
    await publishManagerChange(tx, { topic: "invitations" });
    return "revoked";
  });
}

async function hasBrowserSession(tx: DbTransaction, userId: string, sessionId: string) {
  const [browser] = await tx.select({ id: sessions.id }).from(sessions).where(and(
    eq(sessions.id, sessionId), eq(sessions.userId, userId), gt(sessions.expiresAt, new Date()),
  )).for("key share");
  return Boolean(browser) && await isCurrentBrowserSession(tx, userId, sessionId);
}

/** A verified, cookie-authenticated identity consumes a code only for its own email. */
export async function acceptHostInvitation(db: Db, input: { userId: string; sessionId: string; email: string; code: string }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [person] = await tx.select({ email: users.email }).from(users).where(eq(users.id, input.userId)).for("update");
    if (!person || normalizeEmail(person.email) !== normalizeEmail(input.email)
      || await isEmailRevoked(tx, person.email) || await getUserRole(tx, input.userId)
      || !await hasBrowserSession(tx, input.userId, input.sessionId)) return false;
    const now = new Date();
    const [invite] = await tx.update(hostInvitations).set({ acceptedAt: now }).where(and(
      eq(hostInvitations.codeHash, digest(input.code)), eq(hostInvitations.email, normalizeEmail(input.email)), openInvitation(now),
    )).returning({ id: hostInvitations.id, role: hostInvitations.role });
    if (!invite) return false;
    await tx.insert(userRoles).values({ userId: input.userId, role: invite.role });
    await recordAuthEvent(tx, {
      type: "person.invitation_accepted", userId: input.userId, personId: input.userId, role: invite.role,
      target: { invitationId: invite.id },
    });
    await publishManagerChange(tx, { topic: "invitations" });
    return true;
  });
}

export async function listHostAccess(db: Db, userId: string) {
  const [botGrants, mcpGrants] = await Promise.all([
    db.select({ botId: hostBotGrants.botId, level: hostBotGrants.level }).from(hostBotGrants).where(eq(hostBotGrants.userId, userId)),
    db.select({ id: hostMcpGrants.serverId }).from(hostMcpGrants).where(eq(hostMcpGrants.userId, userId)),
  ]);
  return { bots: botGrants.map(({ botId }) => botId), botLevels: botGrants, mcpServers: mcpGrants.map(({ id }) => id) };
}

export type HostAccessChange = { personId: string; resourceId: string } & (
  | { kind: "bot"; level: BotAccessLevel; termsAccepted: boolean }
  | { kind: "mcp"; allow: boolean }
);

export async function updateHostAccess(db: Db, input: HostAccessChange & { actorId: string }): Promise<"changed" | "not_found" | "provider_terms_required" | "unsupported_shared_provider" | "forbidden"> {
  return db.transaction(async (tx) => {
    const role = await getUserRole(tx, input.actorId);
    await tx.select({ id: users.id }).from(users).where(eq(users.id, input.personId)).for("no key update");
    const targetRole = await getUserRole(tx, input.personId);
    if (!targetRole || targetRole === "owner" || !await lockActorAccess(tx, input.personId)) return "not_found";
    if (!await lockActorAccess(tx, input.actorId)) return "forbidden";
    if (!role || !mayManageHostRole(role, targetRole)) return "forbidden";
    const person = { userId: input.personId };
    let target: AuditTarget;
    if (input.kind === "bot") {
      const [bot] = await tx.select({ id: bots.id, provider: bots.provider, memberPrivate: bots.memberPrivate }).from(bots)
        .where(and(eq(bots.id, input.resourceId), isNull(bots.archivedAt))).for("share");
      if (!bot || bot.memberPrivate) return "not_found";
      if (input.level !== "none" && bot.provider) {
        if (role !== "owner") return "forbidden";
        if (!supportsSharedProvider(bot.provider)) return "unsupported_shared_provider";
        if (!input.termsAccepted) return "provider_terms_required";
      }
      if (input.level !== "none") await tx.insert(hostBotGrants).values({ ...person, botId: bot.id, level: input.level })
        .onConflictDoUpdate({ target: [hostBotGrants.userId, hostBotGrants.botId], set: { level: input.level } });
      else {
        await tx.delete(hostBotGrants).where(and(eq(hostBotGrants.userId, person.userId), eq(hostBotGrants.botId, bot.id)));
        if (targetRole === "member") {
          await cancelTaskContinuations(tx, and(eq(tasks.userId, person.userId), eq(tasks.botId, bot.id))!);
          await pauseRoutines(tx, and(eq(schedules.userId, person.userId), eq(schedules.botId, bot.id))!, input.actorId, "access_revoked");
          await invalidateBotComputers(tx, and(eq(botComputers.userId, person.userId), eq(botComputers.botId, bot.id))!);
        }
      }
      await publishBotChanges(tx, [bot.id], input.level === "none" ? { also: [person.userId] } : undefined);
      if (targetRole === "member") {
        await publishThreadVisibilityChanges(tx, sql`${threads.botId} = ${bot.id} and ${threads.userId} = ${person.userId}`);
      }
      target = { botId: bot.id, outcome: input.level };
    } else {
      const [server] = await tx.select({ id: mcpServers.id }).from(mcpServers).where(eq(mcpServers.id, input.resourceId)).for("share");
      if (!server) return "not_found";
      if (input.allow) await tx.insert(hostMcpGrants).values({ ...person, serverId: server.id }).onConflictDoNothing();
      else {
        await tx.delete(hostMcpGrants).where(and(eq(hostMcpGrants.userId, person.userId), eq(hostMcpGrants.serverId, server.id)));
        await tx.delete(mcpMemberCredentials).where(and(eq(mcpMemberCredentials.userId, person.userId), eq(mcpMemberCredentials.serverId, server.id)));
      }
      target = { serverId: server.id, outcome: input.allow ? "granted" : "revoked" };
    }
    await recordAuthEvent(tx, {
      type: input.kind === "bot" ? "person.bot_access_changed" : "person.mcp_access_changed",
      userId: input.actorId, personId: input.personId, target,
    });
    return "changed";
  });
}

export async function listHostMemberProviders(db: Db) {
  const rows = await db.select().from(hostMemberProviders);
  return rows.map(({ provider }) => provider).filter(supportsSharedProvider).sort();
}

export async function updateHostMemberProvider(db: Db, input: { actorId: string; provider: ProviderId; allow: boolean; termsAccepted: boolean }) {
  return db.transaction(async (tx) => {
    if (await getHostOwnerId(tx) !== input.actorId) return "forbidden" as const;
    if (!supportsSharedProvider(input.provider)) return "unsupported_shared_provider" as const;
    if (input.allow && !input.termsAccepted) return "provider_terms_required" as const;
    if (input.allow) await tx.insert(hostMemberProviders).values({ provider: input.provider }).onConflictDoNothing();
    else {
      await tx.delete(hostMemberProviders).where(eq(hostMemberProviders.provider, input.provider));
      // Admitted Team-key runs stop now, as when the owner revokes a grant. Unadmitted runs are refused at admission.
      const admitted = await tx.select({ userId: threads.userId, threadId: runs.threadId, runId: runs.id }).from(ownerProviderRuns)
        .innerJoin(runs, and(eq(runs.threadId, ownerProviderRuns.threadId), eq(runs.id, ownerProviderRuns.runId)))
        .innerJoin(threads, and(eq(threads.id, runs.threadId), eq(threads.userId, ownerProviderRuns.userId)))
        .where(and(sql`${ownerProviderRuns.provider} = ${input.provider}`, eq(ownerProviderRuns.mode, "shared"), isNull(runs.stopRequestedAt),
          sql`${runs.status} in ('queued', 'leased', 'running')`))
        .orderBy(runs.threadId, runs.id);
      for (const scope of admitted) await requestRunStop(tx, scope);
    }
    await recordAuthEvent(tx, {
      type: "person.member_provider_changed", userId: input.actorId,
      target: { provider: input.provider, outcome: input.allow ? "granted" : "revoked" },
    });
    return "changed" as const;
  });
}

const browserFields = {
  id: sessions.id, userId: sessions.userId, name: sessions.userAgent, createdAt: sessions.createdAt, expiresAt: sessions.expiresAt,
};
const deviceFields = {
  id: hostDeviceKeys.id, userId: hostDeviceKeys.userId, name: hostDeviceKeys.name, createdAt: hostDeviceKeys.createdAt, expiresAt: hostDeviceKeys.expiresAt,
  lastUsedAt: hostDeviceKeys.lastUsedAt,
};

export async function listHostSessions(db: Db, userId: string) {
  const now = new Date();
  const [browser, devices] = await Promise.all([
    db.select(browserFields).from(sessions).where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, now))),
    db.select(deviceFields).from(hostDeviceKeys).where(and(eq(hostDeviceKeys.userId, userId), gt(hostDeviceKeys.expiresAt, now))),
  ]);
  return [...browser.map((row) => ({ ...row, kind: "browser" as const })), ...devices.map((row) => ({ ...row, kind: "device" as const }))]
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

async function lockDeviceBrowser(tx: DbTransaction, userId: string, browserSessionId: string) {
  const [user] = await tx.select({ email: users.email }).from(users).where(eq(users.id, userId)).for("update");
  return Boolean(user && !await isEmailRevoked(tx, user.email) && await getUserRole(tx, userId)
    && await hasBrowserSession(tx, userId, browserSessionId));
}

async function insertDeviceKey(tx: DbTransaction, userId: string, name: string) {
  const key = "obd_" + newSecret();
  const [row] = await tx.insert(hostDeviceKeys).values({
    userId, name, keyHash: digest(key), expiresAt: new Date(Date.now() + DEVICE_LIFETIME_MS),
  }).returning(deviceFields);
  await recordAuthEvent(tx, {
    type: "session.device_key_created", userId, personId: userId, target: { sessionId: row!.id },
  });
  return { ...row!, kind: "device" as const, key };
}

export async function createHostDeviceKey(db: Db, userId: string, browserSessionId: string, name: string) {
  return db.transaction(async (tx) => {
    if (await lockDeviceBrowser(tx, userId, browserSessionId)) return insertDeviceKey(tx, userId, name);
  });
}

const mobileSignInOpen = (flowId: string) => and(eq(mobileSignInRequests.id, flowId),
  gt(mobileSignInRequests.expiresAt, sql`clock_timestamp()`));
const mobileSignInPending = (flowId: string) => and(mobileSignInOpen(flowId), isNull(mobileSignInRequests.codeHash));

export async function beginMobileSignIn(db: Db, name: string) {
  const verifier = newSecret();
  const [row] = await db.insert(mobileSignInRequests).values({
    name, verifierHash: digest(verifier),
    expiresAt: sql`clock_timestamp() + ${MOBILE_SIGN_IN_MINUTES} * interval '1 minute'`,
  }).returning({ flowId: mobileSignInRequests.id });
  return { flowId: row!.flowId, verifier };
}

export async function getMobileSignInRequest(db: Db, flowId: string) {
  const [row] = await db.select({ name: mobileSignInRequests.name }).from(mobileSignInRequests)
    .where(mobileSignInPending(flowId));
  return row;
}

export async function decideMobileSignIn(db: Db, input: {
  flowId: string; userId: string; browserSessionId: string; decision: "allow" | "cancel";
}) {
  const { flowId, userId, browserSessionId, decision } = input;
  return db.transaction(async (tx) => {
    const [request] = await tx.select({ id: mobileSignInRequests.id }).from(mobileSignInRequests)
      .where(mobileSignInPending(flowId)).for("update");
    if (!request || !await lockDeviceBrowser(tx, userId, browserSessionId)) return undefined;
    const code = `${flowId}.${newSecret()}`;
    const [changed] = decision === "cancel"
      ? await tx.delete(mobileSignInRequests).where(mobileSignInPending(flowId)).returning({ id: mobileSignInRequests.id })
      : await tx.update(mobileSignInRequests).set({
        codeHash: digest(code), approvedUserId: userId, approvedSessionId: browserSessionId,
      }).where(mobileSignInPending(flowId)).returning({ id: mobileSignInRequests.id });
    if (!changed) return undefined;
    await recordAuthEvent(tx, {
      type: decision === "allow" ? "session.mobile_sign_in_approved" : "session.mobile_sign_in_cancelled",
      userId, personId: userId,
    });
    // A cancelled browser flow still returns to the phone, with a code that cannot be exchanged.
    return { code };
  });
}

export async function cancelMobileSignIn(db: Db, flowId: string, verifier: string) {
  await db.delete(mobileSignInRequests).where(and(mobileSignInOpen(flowId),
    eq(mobileSignInRequests.verifierHash, digest(verifier))));
}

export async function exchangeMobileSignIn(db: Db, code: string, verifier: string) {
  const flowId = code.slice(0, 36);
  return db.transaction(async (tx) => {
    const [request] = await tx.select().from(mobileSignInRequests).where(and(mobileSignInOpen(flowId),
      eq(mobileSignInRequests.codeHash, digest(code)), eq(mobileSignInRequests.verifierHash, digest(verifier)),
    )).for("update");
    if (!request?.approvedUserId || !request.approvedSessionId
      || !await lockDeviceBrowser(tx, request.approvedUserId, request.approvedSessionId)) return undefined;
    const [used] = await tx.delete(mobileSignInRequests).where(mobileSignInOpen(flowId)).returning({ name: mobileSignInRequests.name });
    if (used) return insertDeviceKey(tx, request.approvedUserId, used.name);
  });
}

export async function purgeExpiredMobileSignIns(db: Db) {
  await db.delete(mobileSignInRequests).where(lte(mobileSignInRequests.expiresAt, sql`clock_timestamp()`));
}

export async function findDeviceUser(db: Db | DbTransaction, key: string) {
  const [row] = await db.select({
    id: users.id, email: users.email, name: users.name, role: userRoles.role, hostOwnerId: hostOwnerIdSelection,
    deviceId: hostDeviceKeys.id, lastUsedAt: hostDeviceKeys.lastUsedAt,
  }).from(hostDeviceKeys).innerJoin(users, eq(users.id, hostDeviceKeys.userId))
    .leftJoin(userRoles, eq(userRoles.userId, users.id))
    .where(and(eq(hostDeviceKeys.keyHash, digest(key)), gt(hostDeviceKeys.expiresAt, new Date()), actorAccessCondition(users.id)));
  return row;
}

const activeDevice = (userId: string, deviceId: string, now: Date) => and(
  eq(hostDeviceKeys.id, deviceId), eq(hostDeviceKeys.userId, userId), gt(hostDeviceKeys.expiresAt, now),
);

export async function issueDesktopSessionCode(db: Db, userId: string, deviceId: string, now: Date) {
  return db.transaction(async (tx) => {
    await tx.delete(desktopSessionCodes).where(lte(desktopSessionCodes.expiresAt, now));
    const [device] = await tx.select({ id: hostDeviceKeys.id }).from(hostDeviceKeys)
      .where(activeDevice(userId, deviceId, now)).for("key share");
    if (!device) return undefined;
    const code = newSecret();
    await tx.insert(desktopSessionCodes).values({
      codeHash: digest(code), userId, deviceId, expiresAt: new Date(now.getTime() + 60_000),
    });
    return { code };
  });
}

export async function consumeDesktopSessionCode(db: Db, code: string, now: Date) {
  // DELETE ... RETURNING admits only one consumer, including across API processes.
  const [binding] = await db.delete(desktopSessionCodes).where(and(
    eq(desktopSessionCodes.codeHash, digest(code)),
    gt(desktopSessionCodes.expiresAt, now),
    exists(db.select({ id: hostDeviceKeys.id }).from(hostDeviceKeys)
      .where(and(eq(hostDeviceKeys.id, desktopSessionCodes.deviceId),
        eq(hostDeviceKeys.userId, desktopSessionCodes.userId), gt(hostDeviceKeys.expiresAt, now)))),
  )).returning({ userId: desktopSessionCodes.userId, deviceId: desktopSessionCodes.deviceId });
  return binding;
}

export async function recordDeviceUse(db: Db, userId: string, deviceId: string, lastUsedAt: Date | null): Promise<void> {
  const now = new Date();
  const minuteAgo = new Date(now.getTime() - 60_000);
  if (lastUsedAt && lastUsedAt >= minuteAgo) return;
  await db.update(hostDeviceKeys).set({ lastUsedAt: now }).where(and(eq(hostDeviceKeys.id, deviceId),
    eq(hostDeviceKeys.userId, userId), or(isNull(hostDeviceKeys.lastUsedAt), lt(hostDeviceKeys.lastUsedAt, minuteAgo))));
}

export async function revokeHostSession(db: Db, input: { actorId: string; userId: string; id: string; kind: "browser" | "device" }) {
  return db.transaction(async (tx) => {
    if (input.kind === "device") {
      const [device] = await tx.select({ id: hostDeviceKeys.id }).from(hostDeviceKeys)
        .where(and(eq(hostDeviceKeys.id, input.id), eq(hostDeviceKeys.userId, input.userId))).for("update");
      if (!device) return false;
      await recordUserComputerRevocation(tx, input.userId, input.id);
    }
    const [row] = input.kind === "browser"
      ? await tx.delete(sessions).where(and(eq(sessions.id, input.id), eq(sessions.userId, input.userId))).returning({ id: sessions.id })
      : await tx.delete(hostDeviceKeys).where(and(eq(hostDeviceKeys.id, input.id), eq(hostDeviceKeys.userId, input.userId))).returning({ id: hostDeviceKeys.id });
    if (!row) return false;
    await recordAuthEvent(tx, {
      type: "session.revoked", userId: input.actorId, personId: input.userId, target: { sessionId: input.id },
    });
    await notifyActorRevoked(tx, input.userId, "feed");
    return true;
  });
}
