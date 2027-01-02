import type { Person, ProviderUsageWindow } from "@ownbot/contracts";
import { HostResponseError } from "../api/json";

/** The link that the web client opens to accept an invitation. */
export function invitationLink(origin: string, code: string) {
  const url = new URL("/", origin);
  url.hash = new URLSearchParams({ invite: code }).toString();
  return url.href;
}

export function usageText({ usedPercent, durationMinutes }: ProviderUsageWindow) {
  const span = !durationMinutes ? "Plan limit" : durationMinutes >= 1440 ? `${Math.round(durationMinutes / 1440)}-day limit` : `${Math.round(durationMinutes / 60)}-hour limit`;
  return `${span}: ${Math.round(Math.min(100, usedPercent))}% used`;
}

export function personDetail(person: Person) {
  const role = person.role === "admin" ? "Administrator" : person.role === "owner" ? "Owner" : person.role === "member" ? "Member" : "No role";
  const signedIn = person.lastSignedInAt ? `Last sign-in ${new Date(person.lastSignedInAt).toLocaleDateString()}` : "Never signed in";
  return [person.revoked ? "Removed" : role, person.name ? person.email : undefined, signedIn].filter(Boolean).join(" · ");
}

export function peopleFailure(error: unknown) {
  const code = error instanceof HostResponseError ? error.code : undefined;
  if (code === "self") return "You cannot change your own access here.";
  if (code === "not_found") return "This person no longer exists.";
  if (code === "offboarding_cleanup_pending") return "Access is revoked. Remove access again to finish stopping their work.";
  return "The change could not be saved. Try again.";
}

export const connectionsOff = "This host is not set up to connect apps. The owner can set it up on the server.";
