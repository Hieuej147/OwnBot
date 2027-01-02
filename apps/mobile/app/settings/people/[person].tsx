import { Redirect } from "expo-router";
import { PersonScreen } from "../../../components/settings/person-screen";
import { useHostManager } from "../../../lib/settings/queries";

export default function HostSettingsRoute() {
  return useHostManager() ? <PersonScreen /> : <Redirect href="/settings" />;
}
