import { MemberWebAccessSettingSchema, MemberWebVisitsSchema, OwnerProviderGrantBodySchema, type OwnerGatewayProvider, type OwnerProviderGrantBody, type ModelGatewayProvider, type SharedProviderQuota, type AuthEvent, type Person, type UserRole, AuthEventsResponseSchema, PeopleResponseSchema } from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

/** Everybody in the deployment (administrators only). */
export async function listPeople(): Promise<Person[]> {
  return PeopleResponseSchema.parse(await apiJson("/api/admin/people?teamQuotas=1")).people;
}

export async function setPersonRole(personId: string, role: UserRole): Promise<void> {
  await apiNoContent(`/api/admin/people/${encodeURIComponent(personId)}/role`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ role }) });
}

/** Removes access: the address is refused at sign-in and every session ends now. */
export async function revokePerson(personId: string): Promise<void> {
  await apiNoContent(`/api/admin/people/${encodeURIComponent(personId)}/revoke`, { method: "POST" });
}

export async function restorePerson(personId: string): Promise<void> {
  await apiNoContent(`/api/admin/people/${encodeURIComponent(personId)}/restore`, { method: "POST" });
}

/** The sign-in audit trail, newest first (administrators only). */
export async function listSignInActivity(limit = 50): Promise<AuthEvent[]> {
  return AuthEventsResponseSchema.parse(await apiJson(`/api/admin/sign-in-activity?limit=${limit}`)).events;
}

export function changeOwnerProvider(personId: string, provider: OwnerGatewayProvider, grant?: OwnerProviderGrantBody) {
  return apiNoContent(`/api/admin/people/${encodeURIComponent(personId)}/owner-providers/${provider}`, grant
    ? { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(OwnerProviderGrantBodySchema.parse(grant)) }
    : { method: "DELETE" });
}

export function setSharedProviderQuota(personId: string, provider: ModelGatewayProvider, quota: SharedProviderQuota) {
  return apiNoContent(`/api/admin/people/${encodeURIComponent(personId)}/team-providers/${provider}/quota`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(quota),
  });
}

const allMembersWebPath = "/api/admin/host/member-web-access";

const memberWebPath = (personId?: string) => personId ? `/api/admin/people/${encodeURIComponent(personId)}/web-access` : allMembersWebPath;

export async function getMemberWebAccess(personId?: string) {
  return MemberWebAccessSettingSchema.parse(await apiJson(memberWebPath(personId))).allowed;
}

export function setMemberWebAccess(allowed: boolean, personId?: string) {
  return apiNoContent(memberWebPath(personId), {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ allowed }),
  });
}

export async function getMemberWebVisits(personId: string) {
  return MemberWebVisitsSchema.parse(await apiJson(`/api/admin/people/${encodeURIComponent(personId)}/web-visits`)).visits;
}
