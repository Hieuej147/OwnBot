import { type AuthEventsResponse, type ModelGatewayProvider, type SharedProviderQuota, type PeopleResponse, type UserRole, type OwnerGatewayProvider, type OwnerProviderGrantBody, mayManageHostRole, AuthEventsResponseSchema, PeopleResponseSchema, MemberWebVisitsSchema, type MemberWebVisit } from "@ownbot/contracts";
import { type Db, changePersonRole, changeOwnerProviderGrant, listOwnerProviderUsage, changeSharedProviderQuota, listSharedProviderUsage, getAllMembersWebAccess, changeMemberWebAccess, getMemberWebAccess, getUserRole, listAuthEvents, listPeople, restoreUserAccess, revokeUserAccess } from "@ownbot/db";
import { SandboxEgressError } from "./sandbox-egress.ts";
import type { Actor } from "../auth/app-auth.ts";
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
  list(actor: Actor, teamQuotas?: boolean): Promise<PeopleResponse>;
  allMembersWebAccess(actor: Actor): Promise<boolean>;
  memberWebAccess(actor: Actor, personId: string): Promise<boolean>;
  setMemberWebAccess(actorId: string, allowed: boolean, personId?: string): Promise<void>;
  memberWebVisits(actor: Actor, personId: string): Promise<MemberWebVisit[]>;
  ownerProvider(actor: Actor, personId: string, provider: OwnerGatewayProvider, grant?: OwnerProviderGrantBody): Promise<void>;
  sharedProviderQuota(actor: Actor, personId: string, provider: ModelGatewayProvider, quota: SharedProviderQuota): Promise<void>;
  setRole(actor: Actor, personId: string, role: Exclude<UserRole, "owner">): Promise<void>;
  revoke(actor: Actor, personId: string): Promise<void>;
  leave(actor: Actor): Promise<void>;
  restore(actor: Actor, personId: string): Promise<void>;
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
  function requireOwner(actor: Actor) {
    if (actor.role !== "owner") throw new AuthRequestError("forbidden");
  }

  async function requireMember(actor: Actor, personId: string) {
    const role = personId === actor.id ? actor.role : await getUserRole(deps.db, personId);
    if (!role || role === "owner") throw new PeopleError("not_found");
  }

  async function changeable(actor: Actor, personId: string): Promise<void> {
    if (personId === actor.id) throw new PeopleError("self");
    const target = await getUserRole(deps.db, personId);
    if (!target) throw new PeopleError("not_found");
    if (!mayManageHostRole(actor.role, target)) {
      throw new AuthRequestError("forbidden");
    }
  }

  return {
    async list(actor, teamQuotas = false) {
      const showProviderGrants = modelGatewayEnabled() && actor.role === "owner";
      const people = await listPeople(deps.db);
      return PeopleResponseSchema.parse({
        people: await Promise.all(people.map(async (person) => ({
          ...person,
          configuredAdmin: person.role === "owner",
          lastSignedInAt: person.lastSignedInAt?.toISOString() ?? null,
          createdAt: person.createdAt.toISOString(),
          ...(showProviderGrants && person.role && person.role !== "owner" ? {
            ownerProviders: await listOwnerProviderUsage(deps.db, person.id, actor.id),
            ...(teamQuotas ? { sharedProviders: await listSharedProviderUsage(deps.db, person.id, true, actor.id) } : {}),
          } : {}),
        }))),
      });
    },

    async allMembersWebAccess(actor) {
      requireOwner(actor);
      return getAllMembersWebAccess(deps.db);
    },

    async memberWebAccess(actor, personId) {
      requireOwner(actor);
      await requireMember(actor, personId);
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

    async memberWebVisits(actor, personId) {
      requireOwner(actor);
      await requireMember(actor, personId);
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

    async ownerProvider(actor, personId, provider, grant) {
      requireOwner(actor);
      if (!modelGatewayEnabled()) throw new PeopleError("not_found");
      const result = await changeOwnerProviderGrant(deps.db, actor.id, personId, provider, grant);
      if (result === "forbidden") throw new AuthRequestError("forbidden");
      if (result === "not_found") throw new PeopleError("not_found");
    },

    async sharedProviderQuota(actor, personId, provider, quota) {
      requireOwner(actor);
      if (!modelGatewayEnabled()) throw new PeopleError("not_found");
      const result = await changeSharedProviderQuota(deps.db, actor.id, personId, provider, quota);
      if (result === "forbidden") throw new AuthRequestError("forbidden");
      if (result === "not_found") throw new PeopleError("not_found");
    },

    async setRole(actor, personId, role) {
      await changeable(actor, personId);
      if (!(await changePersonRole(deps.db, { actorId: actor.id, personId, role }))) throw new PeopleError("not_found");
    },

    async revoke(actor, personId) {
      await changeable(actor, personId);
      if (!(await revokeUserAccess(deps.db, { userId: personId, revokedBy: actor.id }))) throw new PeopleError("not_found");
      logEvent({ event: "auth.access_revoked", userId: personId, revokedBy: actor.id });
      await disconnectRevokedComputers(deps.db, deps.sandbox, { userId: personId });
    },

    async leave(actor) {
      if (actor.role === "owner") throw new AuthRequestError("forbidden");
      if (!await revokeUserAccess(deps.db, { userId: actor.id, revokedBy: actor.id })) throw new PeopleError("not_found");
      await disconnectRevokedComputers(deps.db, deps.sandbox, { userId: actor.id });
    },

    async restore(actor, personId) {
      await changeable(actor, personId);
      if (!(await restoreUserAccess(deps.db, { userId: personId, restoredBy: actor.id }))) throw new PeopleError("not_found");
    },

    async activity(limit) {
      const events = await listAuthEvents(deps.db, { limit });
      return AuthEventsResponseSchema.parse({ events: events.map((event) => ({ ...event, at: event.at.toISOString() })) });
    },
  };
}
