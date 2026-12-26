import { useQuery } from "@tanstack/react-query";
import type { AuthEvent } from "@ownbot/contracts";
import { listSignInActivity } from "../../lib/people/management";
import { queryKeys } from "@ownbot/client-core";
import { SettingsGroup } from "../ui/settings-rows";
import { formatWhen } from "../../lib/people/when";

const who = (party: { id: string; email: string | null } | null) => party?.email ?? "a removed person";

/** One audit row as a sentence: who did what to whom. */
export function describeAuthEvent(event: AuthEvent): string {
  switch (event.type) {
    case "session.signed_in":
      return `${who(event.actor)} signed in`;
    case "session.refused":
      return `${who(event.person)} was refused at sign-in (${event.reason === "email_domain" ? "email domain not admitted" : "access removed"})`;
    case "person.admin_by_configuration":
      return `${who(event.person)} became an administrator by configuration`;
    case "person.role_changed":
      return `${who(event.actor)} made ${who(event.person)} ${event.role === "admin" ? "an administrator" : "a member"}`;
    case "person.access_revoked":
      if (event.actor.id === event.person?.id) return `${who(event.actor)} left the host`;
      return `${who(event.actor)} removed access for ${who(event.person)}`;
    case "person.owner_bootstrapped":
      return `${who(event.person)} set up the host as owner`;
    case "person.owner_identity_linked":
      return `${who(event.person)} linked the host owner to an identity provider`;
    case "person.invitation_created":
      return `${who(event.actor)} created an invitation`;
    case "person.invitation_revoked":
      return `${who(event.actor)} revoked an invitation`;
    case "person.invitation_accepted":
      return `${who(event.actor)} accepted an invitation`;
    case "person.bot_access_changed":
      return `${who(event.actor)} changed bot access for ${who(event.person)}`;
    case "person.member_provider_changed":
      return `${who(event.actor)} changed which providers members can use for private bots`;
    case "person.owner_provider_granted":
      return `${who(event.actor)} granted owner provider access to ${who(event.person)}`;
    case "person.owner_provider_revoked":
      return `${who(event.actor)} revoked owner provider access for ${who(event.person)}`;
    case "person.web_access_granted":
      return `${who(event.actor)} allowed ${event.person ? who(event.person) : "all members"} to turn on Web access`;
    case "person.web_access_revoked":
      return `${who(event.actor)} revoked Web access permission for ${event.person ? who(event.person) : "all members"}`;
    case "person.mcp_access_changed":
      return `${who(event.actor)} changed MCP access for ${who(event.person)}`;
    case "session.revoked":
      return `${who(event.actor)} revoked a session for ${who(event.person)}`;
    case "session.device_key_created":
      return `${who(event.actor)} created a device key`;
    case "session.mobile_sign_in_approved":
      return `${who(event.actor)} approved a mobile sign-in`;
    case "session.mobile_sign_in_cancelled":
      return `${who(event.actor)} cancelled a mobile sign-in`;
    case "person.access_restored":
      return `${who(event.actor)} restored access for ${who(event.person)}`;
  }
}

/** The sign-in audit trail for administrators, newest first. */
export default function SignInActivitySection() {
  const activity = useQuery({ queryKey: queryKeys.signInActivity, queryFn: () => listSignInActivity(50) });
  return (
    <SettingsGroup title="Recent sign-in activity" label="Sign-in activity">
      {activity.data ? (
        activity.data.length > 0 ? (
          <ol className="divide-y divide-border" aria-label="Sign-in activity">
            {activity.data.map((event) => (
              <li key={event.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-3 text-sm">
                <span className="min-w-0 break-words text-foreground">{describeAuthEvent(event)}</span>
                <time dateTime={event.at} className="shrink-0 text-xs text-muted-foreground">{formatWhen(event.at)}</time>
              </li>
            ))}
          </ol>
        ) : (
          <p className="px-4 py-3 text-sm text-muted-foreground">Nothing yet.</p>
        )
      ) : (
        <p className="px-4 py-3 text-sm text-muted-foreground" role={activity.isError ? "alert" : "status"}>{activity.isError ? "Could not load the activity." : "Loading…"}</p>
      )}
    </SettingsGroup>
  );
}
