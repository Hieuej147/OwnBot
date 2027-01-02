import { useQuery } from "@tanstack/react-query";
import { describeAuthEvent, queryKeys } from "@ownbot/client-core";
import { listSignInActivity } from "../../lib/people/management";
import { SettingsGroup } from "../ui/settings-rows";
import { formatWhen } from "../../lib/people/when";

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
