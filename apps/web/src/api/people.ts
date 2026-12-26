import { type OwnerGatewayProvider, type OwnerProviderGrantBody, type AuthEvent, type Person, type UserRole, AuthEventsResponseSchema, PeopleResponseSchema } from "@ownbot/contracts";
import { apiJson, apiNoContent } from "./client";

/** Everybody in the deployment (administrators only). */
export async function listPeople(): Promise<Person[]> {
  return PeopleResponseSchema.parse(await apiJson("/api/admin/people")).people;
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
    ? { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(grant) }
    : { method: "DELETE" });
}
