import { type AuthEventsResponse, type ModelGatewayProvider, type SharedProviderQuota, type PeopleResponse, type UserRole, type OwnerGatewayProvider, type OwnerProviderGrantBody, mayManageHostRole, AuthEventsResponseSchema, PeopleResponseSchema, MemberWebVisitsSchema, type MemberWebVisit } from "@ownbot/contracts";
import { type Db, changePersonRole, changeOwnerProviderGrant, listOwnerProviderUsage, changeSharedProviderQuota, listSharedProviderUsage, getAllMembersWebAccess, changeMemberWebAccess, getMemberWebAccess, getUserRole, listAuthEvents, listPeople, restoreUserAccess, revokeUserAccess } from "@ownbot/db";
import { SandboxEgressError } from "./sandbox-egress.ts";
import { AuthRequestError } from "../auth/errors.ts";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import { disconnectRevokedComputers } from "./computer-revocation.ts";
import { modelGatewayEnabled } from "@ownbot/runner/executor/model-gateway.ts";
import type { SandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";

/**
 * not_found: no such person (or a malformed id); self: an administrator acting on themselves
 * would end their own administrative access. The host owner's membership is protected.
 */
type PeopleErrorCode = "not_found" | "self";

export class PeopleError extends Error {
  constructor(readonly code: PeopleErrorCode) {
    super(code);
    this.name = "PeopleError";
  }
}

export interface PeopleService {
  list(actorId: string, teamQuotas?: boolean): Promise<PeopleResponse>;
  allMembersWebAccess(actorId: string): Promise<boolean>;
  memberWebAccess(actorId: string, personId: string): Promise<boolean>;
  setMemberWebAccess(actorId: string, allowed: boolean, personId?: string): Promise<void>;
  memberWebVisits(actorId: string, personId: string): Promise<MemberWebVisit[]>;
  ownerProvider(actorId: string, personId: string, provider: OwnerGatewayProvider, grant?: OwnerProviderGrantBody): Promise<void>;
  sharedProviderQuota(actorId: string, personId: string, provider: ModelGatewayProvider, quota: SharedProviderQuota): Promise<void>;
  setRole(actorId: string, personId: string, role: Exclude<UserRole, "owner">): Promise<void>;
  revoke(actorId: string, personId: string): Promise<void>;
  leave(actorId: string): Promise<void>;
  restore(actorId: string, personId: string): Promise<void>;
  activity(limit: number): Promise<AuthEventsResponse>;
}

/**
 * An administrator's view of everybody, and the
 * changes they may make. Every change and its audit row are one transaction (packages/db auth.ts).
 * The caller checked that the actor is an administrator.
 */
export function createPeopleService(deps: {
  db: Db;
  sandbox?: Pick<SandboxLifecycle, "removeNow">;
  supervisor?: { url: string; token: string };
}): PeopleService {
  async function requireOwner(actorId: string) {
    if (await getUserRole(deps.db, actorId) !== "owner") throw new AuthRequestError("forbidden");
  }

  async function requireMember(personId: string) {
    const role = await getUserRole(deps.db, personId);
    if (!role || role === "owner") throw new PeopleError("not_found");
  }

  async function changeable(actorId: string, personId: string): Promise<void> {
    const [actor, target] = await Promise.all([getUserRole(deps.db, actorId), getUserRole(deps.db, personId)]);
    if (!target) throw new PeopleError("not_found");
    if (personId === actorId) throw new PeopleError("self");
    if (!actor || !mayManageHostRole(actor, target)) {
      throw new AuthRequestError("forbidden");
    }
  }

  return {
    async list(actorId, teamQuotas = false) {
      const showProviderGrants = modelGatewayEnabled() && await getUserRole(deps.db, actorId) === "owner";
      const people = await listPeople(deps.db);
      return PeopleResponseSchema.parse({
        people: await Promise.all(people.map(async (person) => ({
          ...person,
          configuredAdmin: person.role === "owner",
          lastSignedInAt: person.lastSignedInAt?.toISOString() ?? null,
          createdAt: person.createdAt.toISOString(),
          ...(showProviderGrants && person.role && person.role !== "owner" ? {
            ownerProviders: await listOwnerProviderUsage(deps.db, person.id),
            ...(teamQuotas ? { sharedProviders: await listSharedProviderUsage(deps.db, person.id, true) } : {}),
          } : {}),
        }))),
      });
    },

    async allMembersWebAccess(actorId) {
      await requireOwner(actorId);
      return getAllMembersWebAccess(deps.db);
    },

    async memberWebAccess(actorId, personId) {
      await requireOwner(actorId);
      await requireMember(personId);
      return getMemberWebAccess(deps.db, personId);
    },

    async setMemberWebAccess(actorId, allowed, personId) {
      const targets = await changeMemberWebAccess(deps.db, actorId, allowed, personId);
      if (targets === "forbidden") throw new AuthRequestError("forbidden");
      if (targets === "not_found") throw new PeopleError("not_found");
      const sandbox = deps.sandbox;
      if (!targets.length) return;
      if (!sandbox) throw new SandboxEgressError("sandbox_stop_failed");
      let failed = false;
      for (let start = 0; start < targets.length; start += 8) {
        const outcomes = await Promise.all(targets.slice(start, start + 8).map(async (target) => {
          const outcome = await sandbox.removeNow(target).catch(() => "failed");
          if (outcome !== "failed" && outcome !== "busy") return true;
          logEvent({ event: "sandbox.remove_failed", botId: target.botId, errorName: "SandboxUnavailableError" });
          return false;
        }));
        failed ||= outcomes.includes(false);
      }
      if (failed) throw new SandboxEgressError("sandbox_stop_failed");
    },

    async memberWebVisits(actorId, personId) {
      await requireOwner(actorId);
      await requireMember(personId);
      if (!deps.supervisor) return [];
      try {
        const response = await fetch(new URL("/computers/member-web-visits/" + personId, deps.supervisor.url), {
          headers: { authorization: "Bearer " + deps.supervisor.token },
          redirect: "error",
          signal: AbortSignal.timeout(5_000),
        });
        if (response.ok) return MemberWebVisitsSchema.parse(await response.json()).visits;
        await response.body?.cancel();
      } catch {
        // Keep supervisor details out of client responses.
      }
      throw new SandboxEgressError("web_visits_unavailable");
    },

    async ownerProvider(actorId, personId, provider, grant) {
      if (await getUserRole(deps.db, actorId) !== "owner") throw new AuthRequestError("forbidden");
      if (!modelGatewayEnabled()) throw new PeopleError("not_found");
      const result = await changeOwnerProviderGrant(deps.db, actorId, personId, provider, grant);
      if (result === "forbidden") throw new AuthRequestError("forbidden");
      if (result === "not_found") throw new PeopleError("not_found");
    },

    async sharedProviderQuota(actorId, personId, provider, quota) {
      await requireOwner(actorId);
      if (!modelGatewayEnabled()) throw new PeopleError("not_found");
      const result = await changeSharedProviderQuota(deps.db, actorId, personId, provider, quota);
      if (result === "forbidden") throw new AuthRequestError("forbidden");
      if (result === "not_found") throw new PeopleError("not_found");
    },

    async setRole(actorId, personId, role) {
      await changeable(actorId, personId);
      if (!(await changePersonRole(deps.db, { actorId, personId, role }))) throw new PeopleError("not_found");
    },

    async revoke(actorId, personId) {
      await changeable(actorId, personId);
      if (!(await revokeUserAccess(deps.db, { userId: personId, revokedBy: actorId }))) throw new PeopleError("not_found");
      logEvent({ event: "auth.access_revoked", userId: personId, revokedBy: actorId });
      await disconnectRevokedComputers(deps.db, deps.sandbox, { userId: personId });
    },

    async leave(actorId) {
      const role = await getUserRole(deps.db, actorId);
      if (!role || role === "owner") throw new AuthRequestError("forbidden");
      if (!await revokeUserAccess(deps.db, { userId: actorId, revokedBy: actorId })) throw new PeopleError("not_found");
      await disconnectRevokedComputers(deps.db, deps.sandbox, { userId: actorId });
    },

    async restore(actorId, personId) {
      await changeable(actorId, personId);
      if (!(await restoreUserAccess(deps.db, { userId: personId, restoredBy: actorId }))) throw new PeopleError("not_found");
    },

    async activity(limit) {
      const events = await listAuthEvents(deps.db, { limit });
      return AuthEventsResponseSchema.parse({ events: events.map((event) => ({ ...event, at: event.at.toISOString() })) });
    },
  };
}
