import {
  auditUserComputerRequest, eligibleUserComputerRun, listUserComputers, removeUserComputer,
  resolveUserComputer, userComputerGrant, type Db,
} from "@ownbot/db";
import type { UserComputerDownloadFrame, UserComputerFrame, UserComputerRequest, UserComputerRun } from "@ownbot/contracts";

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
  return {
    async list(userId: string) {
      return { computers: (await listUserComputers(db, userId)).map((row) => ({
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
    async dispatch(scope: UserComputerRun, computerId: string, request: UserComputerRequest | undefined, signal: AbortSignal, input?: DownloadInput) {
      const presence = await resolveUserComputer(db, scope.userId, computerId);
      if (!presence) throw new UserComputerNotFoundError();
      const { sharingOff } = presence;
      const eligible = !signal.aborted && await eligibleUserComputerRun(db, scope, !!request && request.type !== "ping");
      const connection = sockets && presence.connected && presence.apiInstanceId === sockets.instanceId && presence.connectionId
        ? sockets.get(computerId, presence.connectionId) : undefined;
      async function* frames(): AsyncGenerator<UserComputerFrame> {
        if (signal.aborted) return;
        if (!eligible) {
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
        try {
          if (signal.aborted) return;
          for await (const frame of connection.request(request, signal, tracked)) {
            if (frame.type === "data") {
              bytes += Buffer.from(frame.chunk, "base64").length;
            } else {
              if ("bytes" in frame) bytes = frame.bytes;
              await auditUserComputerRequest(db, scope, computerId, request, frame.type === "error" ? "failed" : "completed", bytes);
              recorded = true;
            }
            yield frame;
          }
        } finally {
          if (!recorded) await auditUserComputerRequest(db, scope, computerId, request, "failed", bytes);
        }
      }
      return frames();
    },
  };
}

export type UserComputerService = ReturnType<typeof createUserComputerService>;
