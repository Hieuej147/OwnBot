import {
  HostAccessResponseSchema, HostInviteCreatedSchema, HostInvitesResponseSchema, HostMemberProvidersSchema, HostSessionsResponseSchema,
  type BotAccessLevel, type ProviderId, type UserRole,
} from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

const json = (method: "POST" | "PUT", body: unknown) => ({
  method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const personPath = (personId: string) => `/api/admin/people/${encodeURIComponent(personId)}`;

export function leaveHost() {
  return apiNoContent("/api/me/leave", { method: "POST" });
}

export async function listInvitations() {
  return HostInvitesResponseSchema.parse(await apiJson("/api/admin/invitations")).invitations;
}

export async function createInvitation(email: string, role: Exclude<UserRole, "owner">) {
  return HostInviteCreatedSchema.parse(await apiJson("/api/admin/invitations", json("POST", { email, role })));
}

export function revokeInvitation(id: string) {
  return apiNoContent(`/api/admin/invitations/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function acceptInvitation(code: string) {
  return apiNoContent("/api/invitations/accept", json("POST", { code }));
}

export async function getPersonAccess(personId: string) {
  return HostAccessResponseSchema.parse(await apiJson(`${personPath(personId)}/access`));
}

export function changePersonAccess(personId: string, change: { id: string } & (
  | { kind: "bots"; level: BotAccessLevel; acknowledgeProviderTerms: boolean }
  | { kind: "mcp-servers"; grant: boolean }
)) {
  const body = change.kind === "bots" ? { level: change.level, acknowledgeProviderTerms: change.acknowledgeProviderTerms } : {};
  const put = change.kind === "bots" ? change.level !== "none" : change.grant;
  return apiNoContent(`${personPath(personId)}/access/${change.kind}/${encodeURIComponent(change.id)}`, put ? json("PUT", body) : { method: "DELETE" });
}

export async function listHostMemberProviders() {
  return HostMemberProvidersSchema.parse(await apiJson("/api/admin/member-providers")).providers;
}

export function changeHostMemberProvider(provider: ProviderId, allow: boolean, acknowledgeProviderTerms: boolean) {
  return apiNoContent(`/api/admin/member-providers/${provider}`, allow ? json("PUT", { acknowledgeProviderTerms }) : { method: "DELETE" });
}

export async function getPersonSessions(personId: string) {
  return HostSessionsResponseSchema.parse(await apiJson(`${personPath(personId)}/sessions`)).sessions;
}

export function revokePersonSession(personId: string, kind: "browser" | "device", id: string) {
  return apiNoContent(`${personPath(personId)}/sessions/${kind}/${encodeURIComponent(id)}`, { method: "DELETE" });
}
