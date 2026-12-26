import { type AuthEventsResponse, type PeopleResponse, type UserRole, type OwnerGatewayProvider, type OwnerProviderGrantBody, mayManageHostRole, AuthEventsResponseSchema, PeopleResponseSchema } from "@ownbot/contracts";
import { type Db, changePersonRole, changeOwnerProviderGrant, listOwnerProviderUsage, getUserRole, listAuthEvents, listPeople, restoreUserAccess, revokeUserAccess } from "@ownbot/db";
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
  list(actorId: string): Promise<PeopleResponse>;
  ownerProvider(actorId: string, personId: string, provider: OwnerGatewayProvider, grant?: OwnerProviderGrantBody): Promise<void>;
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
export function createPeopleService(deps: { db: Db; sandbox?: Pick<SandboxLifecycle, "removeNow"> }): PeopleService {
  async function changeable(actorId: string, personId: string): Promise<void> {
    const [actor, target] = await Promise.all([getUserRole(deps.db, actorId), getUserRole(deps.db, personId)]);
    if (!target) throw new PeopleError("not_found");
    if (personId === actorId) throw new PeopleError("self");
    if (!actor || !mayManageHostRole(actor, target)) {
      throw new AuthRequestError("forbidden");
    }
  }

  return {
    async list(actorId) {
      const showProviderGrants = modelGatewayEnabled() && await getUserRole(deps.db, actorId) === "owner";
      const people = await listPeople(deps.db);
      return PeopleResponseSchema.parse({
        people: await Promise.all(people.map(async (person) => ({
          ...person,
          configuredAdmin: person.role === "owner",
          lastSignedInAt: person.lastSignedInAt?.toISOString() ?? null,
          createdAt: person.createdAt.toISOString(),
          ...(showProviderGrants && person.role && person.role !== "owner" ? { ownerProviders: await listOwnerProviderUsage(deps.db, person.id) } : {}),
        }))),
      });
    },

    async ownerProvider(actorId, personId, provider, grant) {
      if (await getUserRole(deps.db, actorId) !== "owner") throw new AuthRequestError("forbidden");
      if (!modelGatewayEnabled()) throw new PeopleError("not_found");
      const result = await changeOwnerProviderGrant(deps.db, actorId, personId, provider, grant);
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
