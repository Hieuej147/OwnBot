import {
  auditUserComputerRequest, eligibleUserComputerRun, listUserComputers, removeUserComputer,
  resolveUserComputer, userComputerGrant, type Db,
} from "@ownbot/db";
import type { UserComputerFrame, UserComputerRequest, UserComputerRun } from "@ownbot/contracts";

export class UserComputerNotFoundError extends Error {
  constructor() {
    super("not_found");
    this.name = "UserComputerNotFoundError";
  }
}

export interface ComputerConnection {
  readonly enabled: boolean;
  request(request: UserComputerRequest, signal: AbortSignal): AsyncIterable<UserComputerFrame>;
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
    async dispatch(scope: UserComputerRun, computerId: string, request: UserComputerRequest | undefined, signal: AbortSignal) {
      const presence = await resolveUserComputer(db, scope.userId, computerId);
      if (!presence) throw new UserComputerNotFoundError();
      const eligible = !signal.aborted && await eligibleUserComputerRun(db, scope);
      const connection = sockets && presence.connected && presence.apiInstanceId === sockets.instanceId && presence.connectionId
        ? sockets.get(computerId, presence.connectionId) : undefined;
      async function* frames(): AsyncGenerator<UserComputerFrame> {
        if (signal.aborted) return;
        if (!eligible) {
          yield { type: "error", code: "denied" };
          return;
        }
        if (!connection?.enabled) {
          yield { type: "error", code: "offline" };
          return;
        }
        if (!request) {
          yield { type: "ping", ok: true, at: Date.now() };
          return;
        }
        await auditUserComputerRequest(db, scope, computerId);
        if (!signal.aborted) yield* connection.request(request, signal);
      }
      return frames();
    },
  };
}

export type UserComputerService = ReturnType<typeof createUserComputerService>;
