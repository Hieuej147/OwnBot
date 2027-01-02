import { describeAuthEvent } from "@ownbot/client-core";
import type { AuthEvent } from "@ownbot/contracts";
import { memo } from "react";
import { View } from "react-native";
import { Text } from "../shared/text";
import { useSignInActivity } from "../../lib/settings/queries";
import { RowGroup } from "../shared/form";
import { ListScreen } from "../shared/list-screen";

/** The host's sign-in audit trail, newest first. Pull down to read it again. */
export function SignInActivityScreen() {
  const activity = useSignInActivity();
  return <ListScreen title="Sign-in activity" query={activity} failure="Could not load the activity.">
    {(events) => events.length ? <RowGroup title="Newest first">{events.map((event) => <ActivityRow key={event.id} event={event} />)}</RowGroup>
      : <Text className="text-muted-foreground">Nothing yet.</Text>}
  </ListScreen>;
}

const ActivityRow = memo(function ActivityRow({ event }: { event: AuthEvent }) {
  return <View accessible className="min-h-14 gap-0.5 px-4 py-2.5">
    <Text className="text-base text-foreground">{describeAuthEvent(event)}</Text>
    <Text className="text-sm text-muted-foreground">{new Date(event.at).toLocaleString()}</Text>
  </View>;
});
