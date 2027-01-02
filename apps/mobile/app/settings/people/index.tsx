import { Redirect } from "expo-router";
import { PeopleScreen } from "../../../components/settings/people-screen";
import { useHostManager } from "../../../lib/settings/queries";

export default function HostSettingsRoute() {
  return useHostManager() ? <PeopleScreen /> : <Redirect href="/settings" />;
}
