import { mayManageHostRole } from "@ownbot/contracts";
import {
  createHostDeviceKey, createHostInvitation, getUserRole, listHostAccess, listHostInvitations, listHostMemberProviders, listHostSessions,
  revokeHostInvitation, revokeHostSession, updateHostAccess, updateHostMemberProvider, type Db, type HostAccessChange,
} from "@ownbot/db";
import { AuthRequestError } from "../auth/errors.ts";
import type { Actor } from "../auth/app-auth.ts";

export class HostMembershipError extends Error {
  constructor(readonly code: "not_found" | "provider_terms_required" | "unsupported_shared_provider") {
    super(code);
  }
}

function dated<T extends { expiresAt: Date }>(row: T) {
  return { ...row, expiresAt: row.expiresAt.toISOString() };
}

function sessionResponse<T extends { expiresAt: Date; createdAt: Date }>(row: T) {
  return { ...dated(row), createdAt: row.createdAt.toISOString() };
}

export function createHostMembershipService(db: Db) {
  async function canManage(actor: Actor, personId: string) {
    const role = await getUserRole(db, personId);
    if (!role) throw new HostMembershipError("not_found");
    if (personId !== actor.id && !mayManageHostRole(actor.role, role)) throw new AuthRequestError("forbidden");
  }

  return {
    async invitations() {
      return { invitations: (await listHostInvitations(db)).map(dated) };
    },
    async invite(actor: Actor, body: { email: string; role: "admin" | "member" }) {
      const invitation = await createHostInvitation(db, { ...body, actorId: actor.id });
      if (!invitation) throw new AuthRequestError("forbidden");
      return dated(invitation);
    },
    async revokeInvitation(actor: Actor, id: string) {
      const result = await revokeHostInvitation(db, { actorId: actor.id, id });
      if (result === "forbidden") throw new AuthRequestError("forbidden");
      if (result === "not_found") throw new HostMembershipError(result);
    },
    async access(actor: Actor, personId: string) {
      await canManage(actor, personId);
      return listHostAccess(db, personId);
    },
    async changeAccess(actor: Actor, input: HostAccessChange) {
      const result = await updateHostAccess(db, { ...input, actorId: actor.id });
      if (result === "forbidden") throw new AuthRequestError("forbidden");
      if (result !== "changed") throw new HostMembershipError(result);
    },
    async memberProviders() {
      return { providers: await listHostMemberProviders(db) };
    },
    async changeMemberProvider(actor: Actor, input: Omit<Parameters<typeof updateHostMemberProvider>[1], "actorId">) {
      const result = await updateHostMemberProvider(db, { ...input, actorId: actor.id });
      if (result === "forbidden") throw new AuthRequestError("forbidden");
      if (result !== "changed") throw new HostMembershipError(result);
    },
    async sessions(actor: Actor, personId: string) {
      await canManage(actor, personId);
      return { sessions: (await listHostSessions(db, personId)).map(sessionResponse) };
    },
    async revokeSession(actor: Actor, personId: string, id: string, kind: "browser" | "device") {
      await canManage(actor, personId);
      if (!await revokeHostSession(db, { actorId: actor.id, userId: personId, id, kind })) {
        throw new HostMembershipError("not_found");
      }
    },
    async createDeviceKey(actor: Actor, browserSessionId: string, name: string) {
      const device = await createHostDeviceKey(db, actor.id, browserSessionId, name);
      if (!device) throw new AuthRequestError("unauthorized");
      return sessionResponse(device);
    },
  };
}

export type HostMembershipService = ReturnType<typeof createHostMembershipService>;
