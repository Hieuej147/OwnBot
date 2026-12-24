import {
  auditUserComputerCommand, auditUserComputerRequest, eligibleUserComputerRun, listUserComputers, removeUserComputer,
  resolveUserComputer, setUserComputerCommandPreference, userComputerCommandGrant, userComputerGrant, type Db,
} from "@ownbot/db";
import { usesUserComputerScreenControl, type UserComputerDownloadFrame, type UserComputerFrame, type UserComputerRequest, type UserComputerRun, type UserComputerWorkerRequest } from "@ownbot/contracts";

export class UserComputerNotFoundError extends Error {
  constructor() {
    super("not_found");
    this.name = "UserComputerNotFoundError";
  }
}

type DownloadInput = (signal: AbortSignal) => AsyncIterable<UserComputerDownloadFrame>;

export interface ComputerConnection {
  readonly enabled: boolean;
  request(request: UserComputerRequest, signal: AbortSignal, input?: DownloadInput): AsyncIterable<UserComputerFrame>;
}

export interface ComputerConnections {
  instanceId: string;
  get(computerId: string, connectionId: string): ComputerConnection | undefined;
  revoke(userId: string, deviceId: string, reason: "removed" | "device_revoked"): void;
}

export function createUserComputerService(db: Db, sockets?: ComputerConnections) {
  const screenSessions = new Map<string, { close(): Promise<void> }>();
  const sessionKey = (scope: UserComputerRun, computerId: string) => `${scope.userId}:${scope.botId}:${scope.threadId}:${scope.runId}:${computerId}`;

  function watchScreen(scope: UserComputerRun, computerId: string, connection: ComputerConnection) {
    const key = sessionKey(scope, computerId);
    const existing = screenSessions.get(key);
    if (existing) return existing;
    const close = async () => {
      if (screenSessions.get(key) !== session) return;
      clearInterval(timer);
      screenSessions.delete(key);
      for await (const _ of connection.request({ type: "screen.end", runId: scope.runId }, AbortSignal.timeout(5_000))) {
        // Drain the terminal response.
      }
    };
    let checking = false;
    const timer = setInterval(() => {
      if (checking) return;
      checking = true;
      void (async () => {
        if (!connection.enabled || !await eligibleUserComputerRun(db, scope, true, true)) await close();
      })().catch(close).catch(() => {}).finally(() => { checking = false; });
    }, 2_000);
    timer.unref();
    const session = { close };
    screenSessions.set(key, session);
    return session;
  }

  return {
    async list(userId: string) {
      return { computers: (await listUserComputers(db, userId)).map(({ systemInfo: _systemInfo, ...row }) => ({
        ...row, lastConnectedAt: row.lastConnectedAt?.toISOString() ?? null,
      })) };
    },
    async remove(userId: string, computerId: string) {
      const deviceId = await removeUserComputer(db, userId, computerId);
      if (!deviceId) throw new UserComputerNotFoundError();
      sockets?.revoke(userId, deviceId, "removed");
    },
    async grant(userId: string, botId: string, enabled?: boolean) {
      const grant = await userComputerGrant(db, { userId, botId }, enabled);
      if (!grant) throw new UserComputerNotFoundError();
      return grant;
    },
    async setCommandPreference(userId: string, botId: string, runWithoutAsking: boolean) {
      const grant = await setUserComputerCommandPreference(db, { userId, botId }, runWithoutAsking);
      if (!grant) throw new UserComputerNotFoundError();
      return grant;
    },
    async dispatch(scope: UserComputerRun, computerId: string, request: UserComputerWorkerRequest | undefined, signal: AbortSignal, input?: DownloadInput) {
      const presence = await resolveUserComputer(db, scope.userId, computerId);
      if (!presence) throw new UserComputerNotFoundError();
      const { sharingOff } = presence;
      const screenAction = request !== undefined && (usesUserComputerScreenControl(request) || request.type === "screen.capture");
      const eligible = request?.type !== "command.run" && !signal.aborted &&
        await eligibleUserComputerRun(db, scope, !!request && request.type !== "ping", screenAction || request?.type.startsWith("screen."));
      const connection = sockets && presence.connected && presence.apiInstanceId === sockets.instanceId && presence.connectionId
        ? sockets.get(computerId, presence.connectionId) : undefined;
      async function* frames(): AsyncGenerator<UserComputerFrame> {
        if (signal.aborted) return;
        if (request?.type === "command.run") {
          yield* commandFrames(db, scope, computerId, request, signal, connection, sharingOff);
          return;
        }
        if (request?.type === "screen.end") {
          await screenSessions.get(sessionKey(scope, computerId))?.close();
          yield { type: "screen.session", state: "ended", reason: "run_ended" };
          return;
        }
        if (request?.type === "screen.watch") {
          if (!eligible) yield { type: "error", code: "denied" };
          else if (!connection?.enabled) yield { type: "error", code: "offline" };
          else yield* connection.request({ type: "screen.watch", runId: scope.runId }, signal);
          return;
        }
        const screenGrant = screenAction && eligible
          ? await userComputerCommandGrant(db, scope) : undefined;
        if (!eligible || (screenAction && !screenGrant)) {
          if (request) await auditUserComputerRequest(db, scope, computerId, request, "denied", 0);
          yield { type: "error", code: "denied" };
          return;
        }
        if (!connection?.enabled) {
          if (request) await auditUserComputerRequest(db, scope, computerId, request, "failed", 0);
          yield { type: "error", code: sharingOff || connection ? "sharing_off" : "offline" };
          return;
        }
        if (!request) {
          yield { type: "ping", ok: true, at: Date.now() };
          return;
        }
        await auditUserComputerRequest(db, scope, computerId, request, "started", 0);
        if (request.type === "ping") {
          if (!signal.aborted) yield* connection.request(request, signal);
          return;
        }
        let bytes = 0;
        let recorded = false;
        const tracked = input && (async function* (lifetime: AbortSignal) {
          for await (const part of input(lifetime)) {
            if (part.type === "data") bytes += Buffer.from(part.chunk, "base64").length;
            yield part;
          }
        });
        const session = screenAction ? watchScreen(scope, computerId, connection) : undefined;
        const stopScreen = () => { void session?.close().catch(() => {}); };
        if (screenAction) signal.addEventListener("abort", stopScreen, { once: true });
        try {
          if (signal.aborted) {
            if (screenAction) stopScreen();
            return;
          }
          const owner = { userId: scope.userId, botId: scope.botId };
          const desktopRequest = request.type === "command.output" || request.type === "command.stop"
            ? { ...request, owner }
            : usesUserComputerScreenControl(request) || request.type === "screen.capture" ? { ...request, ...screenGrant!, runId: scope.runId }
            : request.type === "screen.ui_tree" ? { ...request, runId: scope.runId } : request;
          for await (const frame of connection.request(desktopRequest, signal, tracked)) {
            if (frame.type === "data") {
              bytes += Buffer.from(frame.chunk, "base64").length;
            } else if (frame.type !== "screen.image.chunk" && (frame.type !== "screen.session" || frame.state === "ended")) {
              if ("bytes" in frame) bytes = frame.bytes;
              await auditUserComputerRequest(db, scope, computerId, request, frame.type === "screen.session" ? (frame.reason === "denied" || frame.reason === "portal_denied" ? "denied" : "failed")
                : frame.type === "error" ? (frame.code === "denied" || frame.code === "portal_denied" ? "denied" : "failed") : "completed", bytes, frame);
              recorded = true;
            }
            yield frame;
          }
        } finally {
          signal.removeEventListener("abort", stopScreen);
          if (!recorded && screenAction) stopScreen();
          if (!recorded) await auditUserComputerRequest(db, scope, computerId, request, signal.aborted ? "cancelled" : "failed", bytes);
        }
      }
      return frames();
    },
  };
}

export type UserComputerService = ReturnType<typeof createUserComputerService>;

async function* commandFrames(
  db: Db, scope: UserComputerRun, computerId: string,
  request: Extract<UserComputerWorkerRequest, { type: "command.run" }>, signal: AbortSignal,
  connection: ComputerConnection | undefined, sharingOff: boolean,
): AsyncGenerator<UserComputerFrame> {
  const startedAt = performance.now();
  let confirmed = false;
  const audit = (outcome: Parameters<typeof auditUserComputerCommand>[4], frame?: Extract<UserComputerFrame, { type: "exit" | "command.background" }>) => {
    const exit = frame?.type === "exit" ? frame : undefined;
    const processId = frame?.type === "command.background" ? frame.processId : undefined;
    return auditUserComputerCommand(db, scope, computerId, request, outcome, {
      confirmed, exited: exit !== undefined, durationMs: exit?.durationMs ?? Math.round(performance.now() - startedAt),
      code: exit?.code ?? null, processId,
    });
  };
  const grant = await userComputerCommandGrant(db, scope);
  if (!grant) {
    await audit("denied");
    yield { type: "error", code: "denied" };
    return;
  }
  if (!connection?.enabled) {
    await audit("failed");
    yield { type: "error", code: sharingOff || connection ? "sharing_off" : "offline" };
    return;
  }
  await audit("started");
  let recorded = false;
  try {
    if (signal.aborted) return;
    const owner = request.background ? { userId: scope.userId, botId: scope.botId } : undefined;
    for await (const frame of connection.request({ ...request, ...grant, ...(owner && { owner }) }, signal)) {
      switch (frame.type) {
        case "command.started":
          confirmed = frame.confirmed;
          break;
        case "command.background":
          await audit("completed", frame);
          recorded = true;
          break;
        case "exit":
          await audit(frame.timedOut ? "failed" : "completed", frame);
          recorded = true;
          break;
        case "denied":
        case "cancelled":
        case "error":
          await audit(frame.type === "error" ? "failed" : frame.type);
          recorded = true;
          break;
      }
      yield frame;
    }
  } finally {
    if (!recorded) await audit(signal.aborted ? "cancelled" : "failed");
  }
}
