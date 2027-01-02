import type { ComputerConnections } from "./user-computers.ts";
import { mayManageHostRole, type MobilePushSettingsPatch } from "@ownbot/contracts";
import {
  createHostDeviceKey, createHostInvitation, getUserRole, listHostAccess, listHostInvitations, listHostMemberProviders, listHostSessions,
  revokeHostInvitation, revokeHostSession, updateHostAccess, updateHostMemberProvider, type Db, type HostAccessChange,
  mobilePushEnabled, mobilePushRegistration, mobilePushSettings, registerMobilePush, unregisterMobilePush, updateMobilePushDelivery, updateMobilePushSettings,
  beginMobileSignIn, cancelMobileSignIn, decideMobileSignIn, exchangeMobileSignIn, getMobileSignInRequest,
} from "@ownbot/db";
import { AuthRequestError } from "../auth/errors.ts";
import type { Actor } from "../auth/app-auth.ts";
import type { SandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { disconnectRevokedComputers } from "./computer-revocation.ts";

export class HostMembershipError extends Error {
  constructor(readonly code: "not_found" | "provider_terms_required" | "unsupported_shared_provider") {
    super(code);
  }
}

function dated<T extends { expiresAt: Date }>(row: T) {
  return { ...row, expiresAt: row.expiresAt.toISOString() };
}

function sessionResponse<T extends { expiresAt: Date; createdAt: Date; lastUsedAt?: Date | null }>(row: T) {
  return { ...dated(row), createdAt: row.createdAt.toISOString(), lastUsedAt: row.lastUsedAt?.toISOString() ?? null };
}

export function createHostMembershipService(db: Db, sandbox?: Pick<SandboxLifecycle, "removeNow">, computerSockets?: ComputerConnections) {
  async function canManage(actor: Actor, personId: string) {
    if (personId === actor.id) return;
    const role = await getUserRole(db, personId);
    if (!role) throw new HostMembershipError("not_found");
    if (!mayManageHostRole(actor.role, role)) throw new AuthRequestError("forbidden");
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
      if (input.kind === "bot" && input.level === "none") {
        await disconnectRevokedComputers(db, sandbox, { userId: input.personId, botId: input.resourceId });
      }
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
      if (kind === "device") computerSockets?.revoke(personId, id, "device_revoked");
    },
    async createDeviceKey(actor: Actor, browserSessionId: string, name: string) {
      const device = await createHostDeviceKey(db, actor.id, browserSessionId, name);
      if (!device) throw new AuthRequestError("unauthorized");
      return sessionResponse(device);
    },
    beginMobileSignIn: (name: string) => beginMobileSignIn(db, name),
    cancelMobileSignIn: (flowId: string, verifier: string) => cancelMobileSignIn(db, flowId, verifier),
    async mobileSignInRequest(flowId: string) {
      const request = await getMobileSignInRequest(db, flowId);
      if (!request) throw new HostMembershipError("not_found");
      return request;
    },
    async decideMobileSignIn(actor: Actor, browserSessionId: string, flowId: string, decision: "allow" | "cancel") {
      const result = await decideMobileSignIn(db, { userId: actor.id, browserSessionId, flowId, decision });
      if (!result) throw new HostMembershipError("not_found");
      return result;
    },
    async exchangeMobileSignIn(code: string, verifier: string) {
      const device = await exchangeMobileSignIn(db, code, verifier);
      if (!device) throw new HostMembershipError("not_found");
      return sessionResponse(device);
    },
    async pushStatus(userId: string, deviceId: string) {
      const enabled = mobilePushEnabled();
      return { enabled, registrationId: enabled ? await mobilePushRegistration(db, userId, deviceId) : null };
    },
    async registerPush(userId: string, deviceId: string, token: string) {
      if (!mobilePushEnabled()) throw new HostMembershipError("not_found");
      const registrationId = await registerMobilePush(db, userId, deviceId, token).catch(() => {
        throw new Error("Could not save mobile push registration");
      });
      if (!registrationId) throw new HostMembershipError("not_found");
      return { registrationId };
    },
    async unregisterPush(userId: string, deviceId: string) {
      if (!mobilePushEnabled()) throw new HostMembershipError("not_found");
      await unregisterMobilePush(db, userId, deviceId);
    },
    async savePushDelivery(userId: string, deviceId: string, registrationId: string, androidHeadless: boolean) {
      if (!mobilePushEnabled() || !await updateMobilePushDelivery(db, userId, deviceId, registrationId, androidHeadless)) {
        throw new HostMembershipError("not_found");
      }
    },
    async pushSettings(userId: string, deviceId: string, registrationId: string) {
      if (!mobilePushEnabled()) throw new HostMembershipError("not_found");
      const settings = await mobilePushSettings(db, userId, deviceId, registrationId);
      if (!settings) throw new HostMembershipError("not_found");
      return settings;
    },
    async savePushSettings(userId: string, deviceId: string, registrationId: string, patch: MobilePushSettingsPatch) {
      if (!mobilePushEnabled()) throw new HostMembershipError("not_found");
      const settings = await updateMobilePushSettings(db, userId, deviceId, registrationId, patch);
      if (!settings) throw new HostMembershipError("not_found");
      return settings;
    },
  };
}

export type HostMembershipService = ReturnType<typeof createHostMembershipService>;
