import type {
  UserComputerFrame, UserComputerHello, UserComputerWorkerRequest, UserComputerRun, USER_COMPUTER_LIFECYCLE_EVENTS,
} from "@ownbot/contracts";
import { isUserComputerWindowRequest, redactCliOutput, userComputerScreenAudit } from "@ownbot/contracts";
import { and, desc, eq, gt, isNotNull, sql } from "drizzle-orm";
import { publishChanges, type Db, type DbTransaction } from "../client.ts";
import { hostDeviceKeys, runs, threads, userComputerGrants, userComputers, userRoles } from "../schema.ts";
import { insertAuditEvent } from "./audit.ts";
import { currentChannelTask, isChannelExecutionThread } from "./channel-tasks.ts";
import { getThreadTask } from "./task-activity.ts";
import { getAccessibleBot } from "./host-access.ts";

export const USER_COMPUTER_REMOVED_CHANNEL = "ownbot_user_computer_removed";
const absent = { apiInstanceId: null, connectionId: null, forwardOrigin: null, presenceUntil: null };
const presenceDeadline = sql<Date>`clock_timestamp() + interval '75 seconds'`;
type LifecycleEvent = (typeof USER_COMPUTER_LIFECYCLE_EVENTS)[number];
type SocketIdentity = { userId: string; deviceId: string; apiInstanceId: string; connectionId: string };

/** The owners' computer lists changed: paired, connected, switched, disconnected or removed. */
async function publishComputerChange(tx: DbTransaction, userIds: readonly string[]) {
  if (userIds.length) await publishChanges(tx, [{ userIds, change: { topic: "user-computers" } }]);
}

async function auditComputer(db: Db | DbTransaction, computer: { id: string; userId: string }, event: LifecycleEvent) {
  await insertAuditEvent(db, {
    userId: computer.userId, botId: null, initiatorKind: "person", eventType: event, action: event,
    intent: "write", target: { computerId: computer.id }, decision: "observed", decisionSource: "user_request", carriedOut: false,
  });
}

function socketMatch(socket: SocketIdentity) {
  return and(eq(userComputers.userId, socket.userId), eq(userComputers.deviceId, socket.deviceId),
    eq(userComputers.apiInstanceId, socket.apiInstanceId), eq(userComputers.connectionId, socket.connectionId));
}

export async function pairUserComputer(db: Db, socket: SocketIdentity, hello: UserComputerHello, forwardOrigin?: string) {
  return db.transaction(async (tx) => {
    // Serialize registration and removal on the credential row, including the first hello.
    const [device] = await tx.select({ id: hostDeviceKeys.id }).from(hostDeviceKeys).where(and(
      eq(hostDeviceKeys.id, socket.deviceId), eq(hostDeviceKeys.userId, socket.userId),
      gt(hostDeviceKeys.expiresAt, sql`clock_timestamp()`),
    )).for("update");
    if (!device) return;
    const scope = and(eq(userComputers.userId, socket.userId), eq(userComputers.deviceId, socket.deviceId));
    const [previous] = await tx.select().from(userComputers).where(scope);
    if (hello.computerId && previous?.id !== hello.computerId) return;
    const values = {
      name: hello.name, platform: hello.platform, appVersion: hello.appVersion, enabled: hello.enabled,
      ...(hello.systemInfo ? { systemInfo: hello.systemInfo } : {}),
      apiInstanceId: socket.apiInstanceId, connectionId: socket.connectionId,
      forwardOrigin: forwardOrigin ?? null,
      lastConnectedAt: sql<Date>`clock_timestamp()`, presenceUntil: presenceDeadline,
    };
    const [computer] = previous
      ? await tx.update(userComputers).set(values).where(scope).returning()
      : await tx.insert(userComputers).values({ ...values, userId: socket.userId, deviceId: socket.deviceId }).returning();
    if (!computer) return;
    if (!previous) await auditComputer(tx, computer, "user_computer.paired");
    if ((previous?.enabled ?? false) !== hello.enabled) {
      await auditComputer(tx, computer, hello.enabled ? "user_computer.enabled" : "user_computer.disabled");
    }
    await publishComputerChange(tx, [socket.userId]);
    return computer.id;
  });
}

export async function setUserComputerState(db: Db, socket: SocketIdentity, enabled: boolean) {
  return db.transaction(async (tx) => {
    const [previous] = await tx.select().from(userComputers).where(socketMatch(socket)).for("update");
    if (!previous) return false;
    if (previous.enabled !== enabled) {
      await tx.update(userComputers).set({ enabled }).where(socketMatch(socket));
      await auditComputer(tx, previous, enabled ? "user_computer.enabled" : "user_computer.disabled");
      await publishComputerChange(tx, [socket.userId]);
    }
    return true;
  });
}

export async function refreshUserComputerPresence(db: Db, socket: SocketIdentity) {
  const [row] = await db.update(userComputers).set({ presenceUntil: presenceDeadline }).where(and(
    socketMatch(socket), sql`exists (select 1 from ${hostDeviceKeys} where ${hostDeviceKeys.id} = ${userComputers.deviceId}
      and ${hostDeviceKeys.expiresAt} > clock_timestamp())`,
  )).returning({ id: userComputers.id });
  return Boolean(row);
}

export async function clearUserComputerPresence(db: Db, socket?: SocketIdentity) {
  await db.transaction(async (tx) => {
    const cleared = await tx.update(userComputers).set(absent)
      .where(socket ? socketMatch(socket) : isNotNull(userComputers.connectionId)).returning({ userId: userComputers.userId });
    await publishComputerChange(tx, [...new Set(cleared.map(({ userId }) => userId))]);
  });
}

/** Pairing and removal serialize with the first frame on this generation. */
export async function sendOnCurrentUserComputer(db: Db, socket: SocketIdentity, send: () => void) {
  await db.transaction(async (tx) => {
    const [row] = await tx.select({ id: userComputers.id }).from(userComputers)
      .innerJoin(hostDeviceKeys, eq(hostDeviceKeys.id, userComputers.deviceId))
      .where(and(socketMatch(socket), eq(userComputers.enabled, true),
        gt(userComputers.presenceUntil, sql`clock_timestamp()`), gt(hostDeviceKeys.expiresAt, sql`clock_timestamp()`)))
      .for("update", { of: userComputers });
    if (row) send();
  });
}

export async function listUserComputers(db: Db, userId: string) {
  return db.select({
    id: userComputers.id, name: userComputers.name, platform: userComputers.platform,
    appVersion: userComputers.appVersion, lastConnectedAt: userComputers.lastConnectedAt, systemInfo: userComputers.systemInfo,
    connected: sql<boolean>`coalesce(${userComputers.enabled} and ${userComputers.presenceUntil} > clock_timestamp(), false)`,
  }).from(userComputers).innerJoin(hostDeviceKeys, eq(hostDeviceKeys.id, userComputers.deviceId)).where(and(
    eq(userComputers.userId, userId), gt(hostDeviceKeys.expiresAt, sql`clock_timestamp()`),
  )).orderBy(desc(userComputers.lastConnectedAt), userComputers.id);
}

/** Called before deleting a key. The foreign key removes the row in the same transaction. */
export async function recordUserComputerRevocation(tx: DbTransaction, userId: string, deviceId: string, removed = false) {
  const [computer] = await tx.select().from(userComputers)
    .where(and(eq(userComputers.userId, userId), eq(userComputers.deviceId, deviceId)));
  if (!computer) return;
  await auditComputer(tx, computer, removed ? "user_computer.removed" : "user_computer.revoked");
  await tx.execute(sql`select pg_notify(${USER_COMPUTER_REMOVED_CHANNEL}, ${JSON.stringify({
    userId, deviceId, reason: removed ? "removed" : "device_revoked",
  })})`);
  await publishComputerChange(tx, [userId]);
}

export async function removeUserComputer(db: Db, userId: string, computerId: string) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ deviceId: userComputers.deviceId }).from(userComputers)
      .innerJoin(hostDeviceKeys, eq(hostDeviceKeys.id, userComputers.deviceId))
      .where(and(eq(userComputers.id, computerId), eq(userComputers.userId, userId), eq(hostDeviceKeys.userId, userId)))
      .for("update", { of: hostDeviceKeys });
    if (!row) return;
    await recordUserComputerRevocation(tx, userId, row.deviceId, true);
    await tx.delete(hostDeviceKeys).where(and(eq(hostDeviceKeys.id, row.deviceId), eq(hostDeviceKeys.userId, userId)));
    return row.deviceId;
  });
}

type BotScope = Pick<UserComputerRun, "userId" | "botId">;

export async function userComputerGrant(db: Db, scope: BotScope, enabled?: boolean) {
  const bot = await getAccessibleBot(db, scope);
  if (!bot || bot.archivedAt || bot.runtimeKind === "agui_remote") return;
  if (bot.userId !== scope.userId) {
    const [member] = await db.select({ userId: userRoles.userId }).from(userRoles)
      .where(and(eq(userRoles.userId, scope.userId), eq(userRoles.role, "member")));
    if (!member) return;
  }
  const match = and(eq(userComputerGrants.userId, scope.userId), eq(userComputerGrants.botId, scope.botId));
  if (enabled !== undefined) {
    await db.transaction(async (tx) => {
      const [changed] = enabled
        ? await tx.insert(userComputerGrants).values(scope).onConflictDoNothing().returning()
        : await tx.delete(userComputerGrants).where(match).returning();
      if (changed) {
        const event = enabled ? "user_computer.grant_enabled" : "user_computer.grant_disabled";
        await insertAuditEvent(tx, {
          ...scope, initiatorKind: "person", eventType: event, action: event, intent: "write",
          decision: "observed", decisionSource: "user_request", carriedOut: false,
        });
      }
    });
    if (!enabled) return { enabled };
  }
  const [grant] = await db.select().from(userComputerGrants).where(match);
  return {
    enabled: Boolean(grant),
    ...(grant && bot.userId === scope.userId ? { runWithoutAsking: grant.runWithoutAsking } : {}),
  };
}

export async function setUserComputerCommandPreference(db: Db, scope: BotScope, runWithoutAsking: boolean) {
  return db.transaction(async (tx) => {
    const bot = await getAccessibleBot(tx, scope);
    if (!bot || bot.userId !== scope.userId || bot.archivedAt || bot.runtimeKind === "agui_remote") return;
    const match = and(eq(userComputerGrants.userId, scope.userId), eq(userComputerGrants.botId, scope.botId));
    const [grant] = await tx.select().from(userComputerGrants).where(match).for("update");
    if (!grant) return;
    if (grant.runWithoutAsking !== runWithoutAsking) {
      await tx.update(userComputerGrants).set({ runWithoutAsking }).where(match);
      const event = "user_computer.command_preference_changed";
      await insertAuditEvent(tx, {
        ...scope, initiatorKind: "person", eventType: event, action: event, intent: "write",
        target: { runWithoutAsking: String(runWithoutAsking) },
        decision: "observed", decisionSource: "user_request", carriedOut: false,
      });
    }
    return { enabled: true, runWithoutAsking };
  });
}

export async function userComputerCommandGrant(db: Db, scope: UserComputerRun) {
  if (!await eligibleUserComputerRun(db, scope, true)) return;
  const bot = await getAccessibleBot(db, scope);
  if (!bot || bot.userId !== scope.userId || bot.archivedAt || bot.runtimeKind === "agui_remote") return;
  const [grant] = await db.select().from(userComputerGrants).where(and(
    eq(userComputerGrants.userId, scope.userId), eq(userComputerGrants.botId, scope.botId),
  ));
  if (grant) return {
    confirm: !grant.runWithoutAsking,
    botName: Array.from(bot.name.trim()).slice(0, 40).join("") || "OwnBot",
  };
}

export async function isDirectUserComputerGroupTurn(db: Db, scope: UserComputerRun) {
  const task = await currentChannelTask(db, scope);
  return Boolean(task && task.recipientBotId === scope.botId && task.kind === "request" &&
    task.rootInitiator === "person" && !task.requestedByBotId && !task.parentTaskId);
}

export async function eligibleUserComputerRun(db: Db, scope: UserComputerRun, files = false, requireCurrentLease = false) {
  const [run] = await db.select({ intent: runs.executionIntent }).from(runs)
    .innerJoin(threads, eq(runs.threadId, threads.id)).where(and(
      eq(runs.id, scope.runId), eq(threads.id, scope.threadId), eq(threads.userId, scope.userId),
      eq(threads.botId, scope.botId), eq(runs.status, "running"), eq(runs.initiator, "person"),
      sql`${runs.taskId} is null and ${runs.stopRequestedAt} is null`,
      requireCurrentLease ? sql`(${runs.leaseUntil} is null or ${runs.leaseUntil} > clock_timestamp())` : undefined,
    ));
  const intent = run?.intent;
  if (!intent || intent.initiator !== "person" || intent.bot.id !== scope.botId ||
    intent.bot.runtimeKind === "agui_remote" || intent.continuesRoutine ||
    intent.untrustedPayload || intent.compactContext || intent.taskReports?.notice) return false;
  if (files) {
    const bot = await getAccessibleBot(db, scope);
    if (bot?.userId !== scope.userId || bot.archivedAt || bot.runtimeKind === "agui_remote" || await getThreadTask(db, scope)) return false;
    if ((intent.backgroundWork || await isChannelExecutionThread(db, scope)) &&
      !await isDirectUserComputerGroupTurn(db, scope)) return false;
  } else if (intent.backgroundWork) return false;
  return Boolean((await userComputerGrant(db, scope))?.enabled);
}

export async function resolveUserComputer(db: Db, userId: string, id: string) {
  const [row] = await db.select({
    apiInstanceId: userComputers.apiInstanceId, connectionId: userComputers.connectionId,
    forwardOrigin: userComputers.forwardOrigin,
    sharingOff: sql<boolean>`not ${userComputers.enabled}`,
    connected: sql<boolean>`coalesce(${userComputers.enabled} and ${userComputers.presenceUntil} > clock_timestamp(), false)`,
  }).from(userComputers).innerJoin(hostDeviceKeys, eq(hostDeviceKeys.id, userComputers.deviceId)).where(and(
    eq(userComputers.id, id), eq(userComputers.userId, userId), gt(hostDeviceKeys.expiresAt, sql`clock_timestamp()`),
  ));
  return row;
}

export async function auditUserComputerRequest(
  db: Db, scope: UserComputerRun, computerId: string, request: Exclude<UserComputerWorkerRequest, { type: "command.run" }>,
  outcome: "started" | "completed" | "failed" | "denied" | "cancelled", bytes: number, frame?: UserComputerFrame,
) {
  const ping = request.type === "ping";
  const screen = request.type.startsWith("screen.") || isUserComputerWindowRequest(request);
  const write = ["files.write", "files.download", "files.edit", "files.apply_patch", "files.delete", "files.move", "command.stop"].includes(request.type);
  const paths = frame?.type === "files.apply_patch" ? frame.files.flatMap((file) => [file.path, ...(file.target ? [file.target] : [])]) : [];
  const page = frame?.type === "files.search" || frame?.type === "files.find" ? frame : undefined;
  const matchCount = page?.count ?? (frame?.type === "error" ? frame.matches : undefined);
  if (page) bytes = Buffer.byteLength(JSON.stringify(page.entries));
  if (frame?.type === "command.output") bytes = frame.entries.reduce((total, entry) => total + Buffer.byteLength(entry.chunk), 0);
  await insertAuditEvent(db, {
    ...scope, eventType: "user_computer.requested", action: `user_computer.${request.type}`,
    initiatorKind: "person", intent: request.type === "screen.input" || request.type === "windows.activate" ? "execute" : write ? "write" : "read",
    target: {
      computerId,
      ...(!ping && (screen ? { outcome } : { fileBytes: String(bytes), outcome })),
      ...(request.type === "screen.input" && userComputerScreenAudit(request.action)),
      ...(request.type === "windows.list" && { screenAction: "list_windows" }),
      ...(request.type === "windows.activate" && { screenAction: "activate_window" }),
      ...(("path" in request || request.type === "files.apply_patch" || "pattern" in request) &&
        { path: redactCliOutput("path" in request ? (request.path ?? "~") : "~") }),
      ...("pattern" in request && { query: redactCliOutput(request.pattern) }),
      ...("target" in request && { sourcePath: redactCliOutput(request.path), path: redactCliOutput(request.target) }),
      ...("processId" in request && { processId: request.processId }),
      ...(paths.length > 0 && { paths: paths.map(redactCliOutput).join("\n") }),
      ...(matchCount !== undefined && { matchCount: String(matchCount) }),
    },
    decision: outcome === "denied" ? "deny" : "allow", decisionSource: "user_request",
    carriedOut: ping || outcome === "completed",
  });
}

export async function auditUserComputerCommand(
  db: Db, scope: UserComputerRun, computerId: string,
  request: Extract<UserComputerWorkerRequest, { type: "command.run" }>,
  outcome: "started" | "completed" | "failed" | "denied" | "cancelled",
  details: { durationMs: number; code: number | null; confirmed: boolean; exited: boolean; processId?: string },
) {
  await insertAuditEvent(db, {
    ...scope, eventType: "user_computer.requested", action: "user_computer.command.run",
    initiatorKind: "person", intent: "execute",
    target: {
      computerId, outcome, command: redactCliOutput(request.command), cwd: redactCliOutput(request.cwd ?? "~"),
      exitCode: String(details.code), durationMs: String(details.durationMs), confirmed: String(details.confirmed),
      ...(details.processId && { processId: details.processId }),
    },
    decision: outcome === "denied" ? "deny" : "allow", decisionSource: "user_request",
    carriedOut: details.exited || details.processId !== undefined,
  });
}
